import { memo, useEffect, useId, useState } from "react";
import {
  Button,
  CardSaveBar,
  ConfigSectionCard,
  ConfirmDialog,
  DirectoryPickerField,
  Field,
  Notice,
  SaveBoundaryPill,
  StatusBadge,
  focusFormField,
  usePaperToast,
  useUiLocale,
} from "@hikoo-core/ai-weaver-ui/react";
import { t } from "../i18n.js";
import type { WorkspaceDetailData, WorkspaceSandboxInspect } from "../library-types.js";

export const MAX_EXTRA_WRITE_PATHS = 32;

export interface SandboxSlice {
  enabled: boolean;
  extraWritePaths: string[];
}

export interface WorkspaceSandboxCardProps {
  detail: WorkspaceDetailData;
  sandboxInspect?: WorkspaceSandboxInspect;
  inspectLoading: boolean;
  inspectError: string | null;
  draft: SandboxSlice;
  pristine: SandboxSlice;
  dirty: boolean;
  saving: boolean;
  canSave: boolean;
  changeToken: number;
  onPatchDraft: (patch: Partial<SandboxSlice>) => void;
  onSave: () => Promise<void> | void;
  onReset: () => void;
  onRetryInspect?: () => void;
}

function normalizeExtraPath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length > 1) {
    return trimmed.replace(/\/+$/, "") || "/";
  }
  return trimmed;
}

function isValidAbsolutePath(value: string): boolean {
  if (!value || /[\0\r\n]/.test(value)) return false;
  return value.startsWith("/") || /^[A-Za-z]:[\\/]/.test(value);
}

export const WorkspaceSandboxCard = memo(function WorkspaceSandboxCard({
  detail,
  sandboxInspect,
  inspectLoading,
  inspectError,
  draft,
  pristine,
  dirty,
  saving,
  canSave,
  changeToken,
  onPatchDraft,
  onSave,
  onReset,
  onRetryInspect,
}: WorkspaceSandboxCardProps) {
  useUiLocale();
  const idPrefix = useId();
  const toast = usePaperToast();
  const extraDirInputId = `${idPrefix}-extra-dir`;

  const [pendingPath, setPendingPath] = useState("");
  const [addError, setAddError] = useState<string | null>(null);
  const [relaxConfirmOpen, setRelaxConfirmOpen] = useState(false);

  useEffect(() => {
    setPendingPath("");
    setAddError(null);
    setRelaxConfirmOpen(false);
  }, [detail.id]);

  const unsupported = sandboxInspect !== undefined && !sandboxInspect.supported;
  const controlsDisabled = Boolean(detail.rootMissing) || unsupported;

  const failAdd = (msg: string) => {
    setAddError(msg);
    toast.push({ tone: "error", text: msg });
    focusFormField(extraDirInputId);
  };

  const tryAddExtraPath = (raw: string): boolean => {
    setAddError(null);
    const normalized = normalizeExtraPath(raw);
    if (!normalized) return false;
    if (!isValidAbsolutePath(normalized)) {
      failAdd(t("library.sandbox.errInvalidPath", "请输入有效的绝对目录路径（例如 /path/to/cache）。"));
      return false;
    }
    if (draft.extraWritePaths.includes(normalized)) {
      failAdd(t("library.sandbox.errDuplicate", "该目录已在额外允许列表中。"));
      return false;
    }
    if (draft.extraWritePaths.length >= MAX_EXTRA_WRITE_PATHS) {
      failAdd(t("library.sandbox.errMaxPaths", "最多支持配置 32 个额外允许写入目录。"));
      return false;
    }
    onPatchDraft({ extraWritePaths: [...draft.extraWritePaths, normalized] });
    setPendingPath("");
    return true;
  };

  const handleRemoveExtraPath = (target: string) => {
    setAddError(null);
    onPatchDraft({ extraWritePaths: draft.extraWritePaths.filter((item) => item !== target) });
  };

  const disablingSandbox = pristine.enabled && !draft.enabled;
  const addedExtraCount = draft.extraWritePaths.filter((p) => !pristine.extraWritePaths.includes(p)).length;
  const relaxesBoundary = disablingSandbox || addedExtraCount > 0;

  const handleRequestSave = () => {
    if (!canSave || saving || controlsDisabled) return;
    if (relaxesBoundary) {
      setRelaxConfirmOpen(true);
      return;
    }
    void onSave();
  };

  const handleConfirmRelaxSave = async () => {
    setRelaxConfirmOpen(false);
    await onSave();
  };

  const relaxDialogText =
    disablingSandbox && addedExtraCount > 0
      ? t(
          "library.sandbox.relaxBothText",
          "即将关闭写边界沙箱并新增 {count} 个额外允许写入目录，之后新启动或续接的托管 CLI 会话将放宽工作区外写入限制（已运行会话不受影响）。确认保存吗？",
          { count: addedExtraCount },
        )
      : disablingSandbox
        ? t(
            "library.sandbox.relaxDisableText",
            "即将关闭写边界沙箱：之后新启动或续接的托管 CLI 会话将不再受工作区外写拦截约束（已运行会话不受影响）。确认保存吗？",
          )
        : t(
            "library.sandbox.relaxExtraText",
            "即将新增 {count} 个额外允许写入目录，新启动或续接的托管 CLI 会话将可写入这些工作区外路径（~/.hikoo、~/.ssh、~/.aws 等敏感目录仍永久受保护）。确认保存吗？",
            { count: addedExtraCount },
          );

  const defaultPaths = sandboxInspect?.defaultWritePaths ?? [];
  const cachePaths = sandboxInspect?.cacheWritePaths ?? [];

  return (
    <>
      <ConfigSectionCard
        dirty={dirty && !controlsDisabled}
        title={t("library.sandbox.cardTitle", "工作区写边界沙箱策略")}
        subtitle={t(
          "library.sandbox.cardSub",
          "通过 macOS 内核写边界限制托管 CLI 会话仅写入本工作区及白名单目录，防止在工作区外产生失控临时文件。",
        )}
        badge={
          controlsDisabled ? (
            <SaveBoundaryPill state="locked" />
          ) : (
            <SaveBoundaryPill state={dirty ? "dirty" : "active"} />
          )
        }
        footActions={
          !controlsDisabled ? (
            <CardSaveBar
              dirty={dirty}
              saving={saving}
              canSave={canSave}
              changeToken={changeToken}
              onSave={handleRequestSave}
              onReset={() => {
                setAddError(null);
                setPendingPath("");
                onReset();
              }}
            />
          ) : undefined
        }
      >
        {detail.rootMissing ? (
          <Notice
            tone="warn"
            text={t("library.detail.rootMissingLocked", "原工作区根目录无法访问，请先在下方重绑根目录后再编辑此区块。")}
          />
        ) : (
          <div className="library-sandbox-body" data-sandbox-card="">
            {unsupported && (
              <Notice
                tone="warn"
                text={
                  sandboxInspect.reason && !/sandbox-exec/i.test(sandboxInspect.reason)
                    ? sandboxInspect.reason
                    : t(
                        "library.sandbox.unsupportedDefault",
                        "当前系统环境不支持限制新会话的文件写入范围。如果这项隔离对你很重要，请在支持的环境中再启动会话。",
                      )
                }
              />
            )}

            <div className="library-sandbox-toggle-bar">
              <label className="sp-switch library-sandbox-switch" htmlFor={`${idPrefix}-enabled`}>
                <input
                  id={`${idPrefix}-enabled`}
                  type="checkbox"
                  role="switch"
                  checked={unsupported ? false : draft.enabled}
                  disabled={controlsDisabled}
                  onChange={(e) => onPatchDraft({ enabled: e.target.checked })}
                />
                <span className="library-sandbox-switch-text">
                  {t("library.sandbox.toggleLabel", "启用工作区写边界沙箱（受控模式）")}
                </span>
              </label>

              <div className="library-sandbox-status-pill">
                {unsupported ? (
                  <StatusBadge tone="idle">{t("library.sandbox.stateUnsupported", "当前平台不支持")}</StatusBadge>
                ) : inspectLoading && !sandboxInspect ? (
                  <StatusBadge tone="idle">{t("library.sandbox.stateProbing", "检测沙箱能力…")}</StatusBadge>
                ) : draft.enabled ? (
                  <StatusBadge tone="ok">{t("library.sandbox.stateEnabled", "受控隔离已启用")}</StatusBadge>
                ) : (
                  <StatusBadge tone="waiting">{t("library.sandbox.stateDisabled", "已关闭（仅提示）")}</StatusBadge>
                )}
              </div>
            </div>

            <p className="library-sandbox-lifecycle">
              {t(
                "library.sandbox.lifecycleHint",
                "保存后仅对之后新启动或续接的会话生效；已运行中的会话不受影响，需重启后生效。",
              )}
            </p>

            {!unsupported && !draft.enabled && (
              <Notice
                tone="warn"
                text={t(
                  "library.sandbox.disabledWarn",
                  "关闭后仅提示、不再拦截工作区外写入，已运行会话不受影响。",
                )}
              />
            )}

            <Notice
              tone="info"
              quiet
              text={t(
                "library.sandbox.honestBoundary",
                "诚实边界：仅约束 Hikoo 启动的已适配托管 CLI 成员会话；Antigravity 等外部桌面应用、系统交互终端、relay/工作台等无成员绑定的入口及未适配的旧/第三方适配器不在本轮写边界覆盖内；嵌套沙箱环境将自动降级并提示。",
              )}
            />

            <Field
              label={t("library.sandbox.defaultPathsLabel", "默认写白名单（只读）")}
              hint={t(
                "library.sandbox.defaultPathsHint",
                "默认包含本工作区、登记 Git 仓库与物理临时目录（.hikoo/tmp）；每会话隔离引擎目录由运行时自动放行；~/.hikoo、~/.ssh、~/.aws 等敏感目录始终永久禁止写入。",
              )}
            >
              {inspectLoading && !sandboxInspect ? (
                <span className="sp-meta">{t("library.sandbox.defaultPathsLoading", "正在读取运行态白名单…")}</span>
              ) : inspectError && !sandboxInspect ? (
                <Notice
                  tone="warn"
                  quiet
                  text={inspectError}
                  actions={
                    onRetryInspect ? (
                      <Button size="small" variant="quiet" onClick={onRetryInspect}>
                        {t("library.action.refresh", "刷新")}
                      </Button>
                    ) : undefined
                  }
                />
              ) : (
                <div className="library-sandbox-readonly-list">
                  {defaultPaths.map((p) => (
                    <div key={p} className="library-sandbox-path-row library-sandbox-path-row--readonly">
                      <span className="library-sandbox-path-text sp-mono" title={p}>
                        {p}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </Field>

            {cachePaths.length > 0 && (
              <Field label={t("library.sandbox.cachePathsLabel", "系统缓存默认放行（只读）")}>
                <div className="library-sandbox-readonly-list">
                  {cachePaths.map((p) => (
                    <div key={p} className="library-sandbox-path-row library-sandbox-path-row--readonly">
                      <span className="library-sandbox-path-text sp-mono" title={p}>
                        {p}
                      </span>
                    </div>
                  ))}
                </div>
              </Field>
            )}

            <Field
              htmlFor={extraDirInputId}
              reserveMessageSlot
              label={
                <span className="library-sandbox-extra-label">
                  <span>{t("library.sandbox.extraPathsLabel", "额外允许写入目录（可选，最多 32 项）")}</span>
                  <span className="library-sandbox-extra-count sp-mono">
                    {draft.extraWritePaths.length} / {MAX_EXTRA_WRITE_PATHS}
                  </span>
                </span>
              }
              hint={t(
                "library.sandbox.extraPathsHint",
                "仅接受本机已存在的绝对目录路径（例如外部包管理器全局缓存）；根目录、/Volumes 及 ~/.hikoo 等敏感目录会被后端拒绝。",
              )}
              error={addError ?? undefined}
            >
              <div className="library-sandbox-extra-wrap">
                {draft.extraWritePaths.length === 0 ? (
                  <p className="sp-meta" style={{ margin: 0 }}>
                    {t(
                      "library.sandbox.extraPathsEmpty",
                      "未配置额外允许写入目录（pnpm 默认使用工作区内 store，通常无需额外放行）。",
                    )}
                  </p>
                ) : (
                  <div className="library-sandbox-extra-list" role="list">
                    {draft.extraWritePaths.map((path) => (
                      <div key={path} role="listitem" className="library-sandbox-path-row">
                        <span className="library-sandbox-path-text sp-mono" title={path}>
                          {path}
                        </span>
                        <Button
                          size="small"
                          variant="quiet"
                          className="sp-button--danger"
                          disabled={controlsDisabled}
                          onClick={() => handleRemoveExtraPath(path)}
                        >
                          {t("library.action.remove", "移除")}
                        </Button>
                      </div>
                    ))}
                  </div>
                )}

                <div className="library-sandbox-add-row">
                  <div
                    className="library-sandbox-add-picker"
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && pendingPath.trim()) {
                        e.preventDefault();
                        tryAddExtraPath(pendingPath);
                      }
                    }}
                  >
                    <DirectoryPickerField
                      id={extraDirInputId}
                      invalid={Boolean(addError)}
                      value={pendingPath}
                      title={t("library.sandbox.addDirTitle", "选择额外允许写入目录")}
                      placeholder={t("library.sandbox.addDirPh", "选择或输入额外允许写入的绝对目录路径…")}
                      chooseLabel={t("library.action.chooseDir", "选择目录…")}
                      disabled={controlsDisabled || draft.extraWritePaths.length >= MAX_EXTRA_WRITE_PATHS}
                      onChange={(val) => {
                        setPendingPath(val);
                        if (addError) setAddError(null);
                      }}
                    />
                  </div>
                  <Button
                    size="small"
                    disabled={
                      controlsDisabled ||
                      !pendingPath.trim() ||
                      draft.extraWritePaths.length >= MAX_EXTRA_WRITE_PATHS
                    }
                    onClick={() => tryAddExtraPath(pendingPath)}
                  >
                    {t("library.sandbox.addDirBtn", "添加目录")}
                  </Button>
                </div>
              </div>
            </Field>
          </div>
        )}
      </ConfigSectionCard>

      <ConfirmDialog
        open={relaxConfirmOpen}
        title={t("library.sandbox.relaxTitle", "确认放宽工作区写边界？")}
        text={relaxDialogText}
        confirmLabel={t("library.sandbox.relaxConfirm", "确认保存")}
        cancelLabel={t("library.action.cancel", "取消")}
        danger={false}
        busy={saving}
        onCancel={() => {
          if (!saving) setRelaxConfirmOpen(false);
        }}
        onConfirm={() => void handleConfirmRelaxSave()}
      />
    </>
  );
});
