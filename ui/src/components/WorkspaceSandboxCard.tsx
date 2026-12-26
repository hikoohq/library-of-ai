import { memo, useEffect, useId, useMemo, useState } from "react";
import {
  Button,
  ConfigSectionCard,
  DirectoryPickerField,
  Field,
  HelpTip,
  Notice,
  PaperSegmented,
  Select,
  StatusBadge,
  focusFormField,
  useUiLocale,
  type PaperSegmentedOption,
  type SelectOptionItem,
} from "@hikoo-core/ai-weaver-ui/react";
import { t } from "../i18n.js";
import type {
  SandboxEgressMode,
  SandboxFileScope,
  SandboxLocalPortMode,
  SandboxSeatCoverageReasonCode,
  WorkspaceDetailData,
  WorkspaceSandboxDraft,
  WorkspaceSandboxInspect,
  WorkspaceSandboxSeatCoverageItem,
} from "../library-types.js";

export const MAX_EXTRA_WRITE_PATHS = 32;
export const MAX_ALLOWED_LOCAL_PORTS = 64;
export const MAX_ALLOWED_DOMAINS = 128;

export type SandboxSlice = WorkspaceSandboxDraft;

export interface SandboxPendingFlushResult {
  ok: boolean;
  error?: string;
  focusFieldId?: string;
  sandbox: SandboxSlice;
}

export interface WorkspaceSandboxCardProps {
  detail: WorkspaceDetailData;
  sandboxInspect?: WorkspaceSandboxInspect;
  inspectLoading: boolean;
  inspectError: string | null;
  draft: SandboxSlice;
  dirty: boolean;
  embedded?: boolean;
  resetSignal?: number;
  onPatchDraft: (patch: Partial<SandboxSlice>) => void;
  onPendingChange?: (hasPending: boolean) => void;
  flushPendingRef?: { current: (() => SandboxPendingFlushResult) | null };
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

function parseDomainInputs(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const token of raw.split(/[,，\r\n]+/)) {
    const trimmed = token.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
    if (out.length >= MAX_ALLOWED_DOMAINS) break;
  }
  return out;
}

function seatCoverageReasonText(reasonCode: SandboxSeatCoverageReasonCode): string {
  switch (reasonCode) {
    case "enforced":
      return t("library.sandbox.coverageReason.enforced", "按已保存策略限制工作区外写入（运行中会话需重启生效）");
    case "desktop_app":
      return t("library.sandbox.coverageReason.desktop_app", "桌面应用，不限制工作区外文件写入");
    case "adapter_unadapted":
      return t("library.sandbox.coverageReason.adapter_unadapted", "该引擎使用自有隔离，不套用写边界");
    case "platform_unsupported":
      return t("library.sandbox.coverageReason.platform_unsupported", "当前系统不支持文件写边界");
    case "full_machine":
      return t("library.sandbox.coverageReason.full_machine", "已放开整机文件写入");
    case "unresolved":
    default:
      return t("library.sandbox.coverageReason.unresolved", "引擎暂不可用或未就绪，按未受保护计");
  }
}

function summarizeSeatCoverage(items: readonly WorkspaceSandboxSeatCoverageItem[]) {
  const total = items.length;
  let protectedCount = 0;
  for (const item of items) {
    if (item.writeBoundaryProtected) protectedCount += 1;
  }
  const unprotectedCount = total - protectedCount;
  const state: "empty" | "all-protected" | "partial" | "none-protected" =
    total === 0
      ? "empty"
      : unprotectedCount === 0
        ? "all-protected"
        : protectedCount === 0
          ? "none-protected"
          : "partial";
  return { total, protectedCount, unprotectedCount, state };
}

export const WorkspaceSandboxCard = memo(function WorkspaceSandboxCard({
  detail,
  sandboxInspect,
  inspectLoading,
  inspectError,
  draft,
  dirty,
  embedded = false,
  resetSignal = 0,
  onPatchDraft,
  onPendingChange,
  flushPendingRef,
  onRetryInspect,
}: WorkspaceSandboxCardProps) {
  const locale = useUiLocale();
  const idPrefix = useId();
  const extraDirInputId = `${idPrefix}-extra-dir`;
  const portInputId = `${idPrefix}-local-port`;
  const domainsInputId = `${idPrefix}-allowed-domains`;

  const [pendingPath, setPendingPath] = useState("");
  const [addPathError, setAddPathError] = useState<string | null>(null);
  const [pendingPort, setPendingPort] = useState("");
  const [addPortError, setAddPortError] = useState<string | null>(null);
  const [domainsOpen, setDomainsOpen] = useState<boolean>(() => draft.allowedDomains.length > 0);
  const [domainsText, setDomainsText] = useState<string>(() => draft.allowedDomains.join("\n"));

  useEffect(() => {
    setPendingPath("");
    setAddPathError(null);
    setPendingPort("");
    setAddPortError(null);
    setDomainsText(draft.allowedDomains.join("\n"));
    setDomainsOpen(draft.allowedDomains.length > 0);
  }, [detail.id, resetSignal]);

  // Keep local textarea aligned if draft.allowedDomains changed from external refresh/reset.
  useEffect(() => {
    const parsedLocal = parseDomainInputs(domainsText);
    const same =
      parsedLocal.length === draft.allowedDomains.length &&
      parsedLocal.every((item, idx) => item.toLowerCase() === draft.allowedDomains[idx]?.toLowerCase());
    if (!same) {
      setDomainsText(draft.allowedDomains.join("\n"));
      if (draft.allowedDomains.length > 0) setDomainsOpen(true);
    }
  }, [draft.allowedDomains]);

  const unsupported = sandboxInspect !== undefined && !sandboxInspect.supported;
  // Windows or Linux without bwrap still edit & persist SandboxPolicy for EgressProxyServer & native engine sandbox.
  const controlsDisabled = Boolean(detail.rootMissing);

  const fileScopeOptions = useMemo<readonly PaperSegmentedOption<SandboxFileScope>[]>(() => {
    void locale;
    return [
      { value: "workspace", label: t("library.sandbox.scope.workspace", "仅当前工作区") },
      { value: "workspace-plus", label: t("library.sandbox.scope.workspacePlus", "工作区 + 指定目录") },
      { value: "full-machine", label: t("library.sandbox.scope.fullMachine", "允许整机文件") },
    ];
  }, [locale]);

  const localPortOptions = useMemo<readonly PaperSegmentedOption<SandboxLocalPortMode>[]>(() => {
    void locale;
    return [
      { value: "restricted", label: t("library.sandbox.portMode.restricted", "受控端口（默认）") },
      { value: "all-local", label: t("library.sandbox.portMode.allLocal", "放开全部本机端口") },
    ];
  }, [locale]);

  const egressModeOptions = useMemo<SelectOptionItem[]>(() => {
    void locale;
    return [
      { value: "global", label: t("library.sandbox.egress.global", "跟随全局默认") },
      { value: "proxy-routed", label: t("library.sandbox.egress.proxyRouted", "正常联网并按代理路由") },
      { value: "proxy-only", label: t("library.sandbox.egress.proxyOnly", "强制经代理、禁止直连") },
      { value: "offline", label: t("library.sandbox.egress.offline", "完全断外网") },
    ];
  }, [locale]);

  const failAddPath = (msg: string) => {
    setAddPathError(msg);
    focusFormField(extraDirInputId);
  };

  const validateExtraPath = (
    raw: string,
    existing: readonly string[],
  ): { ok: true; value: string } | { ok: false; error: string } | null => {
    const normalized = normalizeExtraPath(raw);
    if (!normalized) return null;
    if (!isValidAbsolutePath(normalized)) {
      return { ok: false, error: t("library.sandbox.errInvalidPath", "请输入有效的绝对目录路径（例如 /path/to/cache）。") };
    }
    if (existing.includes(normalized)) {
      return { ok: false, error: t("library.sandbox.errDuplicate", "该目录已在额外允许列表中。") };
    }
    if (existing.length >= MAX_EXTRA_WRITE_PATHS) {
      return { ok: false, error: t("library.sandbox.errMaxPaths", "最多支持配置 32 个额外允许写入目录。") };
    }
    return { ok: true, value: normalized };
  };

  const tryAddExtraPath = (raw: string): boolean => {
    setAddPathError(null);
    const checked = validateExtraPath(raw, draft.extraWritePaths);
    if (!checked) return false;
    if (!checked.ok) {
      failAddPath(checked.error);
      return false;
    }
    onPatchDraft({ extraWritePaths: [...draft.extraWritePaths, checked.value] });
    setPendingPath("");
    return true;
  };

  const handleRemoveExtraPath = (target: string) => {
    setAddPathError(null);
    onPatchDraft({ extraWritePaths: draft.extraWritePaths.filter((item) => item !== target) });
  };

  const failAddPort = (msg: string) => {
    setAddPortError(msg);
    focusFormField(portInputId);
  };

  const validateLocalPort = (
    raw: string,
    existing: readonly number[],
  ): { ok: true; value: number } | { ok: false; error: string } | null => {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const port = Number(trimmed);
    if (!/^\d+$/.test(trimmed) || !Number.isInteger(port) || port < 1 || port > 65535) {
      return { ok: false, error: t("library.sandbox.errInvalidPort", "请输入 1–65535 之间的有效本机端口号（例如 5432）。") };
    }
    if (existing.includes(port)) {
      return { ok: false, error: t("library.sandbox.errDuplicatePort", "该端口已在白名单中。") };
    }
    if (existing.length >= MAX_ALLOWED_LOCAL_PORTS) {
      return { ok: false, error: t("library.sandbox.errMaxPorts", "最多支持配置 64 个已批准本机端口。") };
    }
    return { ok: true, value: port };
  };

  const tryAddLocalPort = (raw: string): boolean => {
    setAddPortError(null);
    const checked = validateLocalPort(raw, draft.allowedLocalPorts);
    if (!checked) return false;
    if (!checked.ok) {
      failAddPort(checked.error);
      return false;
    }
    onPatchDraft({ allowedLocalPorts: [...draft.allowedLocalPorts, checked.value].sort((a, b) => a - b) });
    setPendingPort("");
    return true;
  };

  const hasPending =
    !controlsDisabled &&
    ((draft.fileScope === "workspace-plus" && pendingPath.trim().length > 0) ||
      (draft.localPortMode === "restricted" && pendingPort.trim().length > 0));

  useEffect(() => {
    onPendingChange?.(hasPending);
  }, [hasPending, onPendingChange]);

  useEffect(() => () => {
    onPendingChange?.(false);
  }, [onPendingChange]);

  useEffect(() => {
    if (!flushPendingRef) return;
    flushPendingRef.current = (): SandboxPendingFlushResult => {
      if (controlsDisabled) return { ok: true, sandbox: draft };
      let nextExtraPaths = draft.extraWritePaths;
      let nextLocalPorts = draft.allowedLocalPorts;
      let clearPendingPath = false;
      let clearPendingPort = false;
      const patch: Partial<SandboxSlice> = {};

      if (draft.fileScope !== "workspace-plus") {
        if (nextExtraPaths.length > 0) {
          nextExtraPaths = [];
          patch.extraWritePaths = [];
        }
        if (pendingPath || addPathError) {
          clearPendingPath = true;
        }
      } else if (pendingPath.trim()) {
        const checked = validateExtraPath(pendingPath, nextExtraPaths);
        if (checked && !checked.ok) {
          failAddPath(checked.error);
          return { ok: false, error: checked.error, focusFieldId: extraDirInputId, sandbox: draft };
        }
        if (checked && checked.ok) {
          nextExtraPaths = [...nextExtraPaths, checked.value];
          patch.extraWritePaths = nextExtraPaths;
          clearPendingPath = true;
        }
      }

      if (draft.localPortMode === "restricted" && pendingPort.trim()) {
        const checked = validateLocalPort(pendingPort, nextLocalPorts);
        if (checked && !checked.ok) {
          failAddPort(checked.error);
          return { ok: false, error: checked.error, focusFieldId: portInputId, sandbox: draft };
        }
        if (checked && checked.ok) {
          nextLocalPorts = [...nextLocalPorts, checked.value].sort((a, b) => a - b);
          patch.allowedLocalPorts = nextLocalPorts;
          clearPendingPort = true;
        }
      }

      if (clearPendingPath || clearPendingPort || patch.extraWritePaths !== undefined) {
        if (Object.keys(patch).length > 0) {
          onPatchDraft(patch);
        }
        if (clearPendingPath) {
          setPendingPath("");
          setAddPathError(null);
        }
        if (clearPendingPort) {
          setPendingPort("");
          setAddPortError(null);
        }
      }

      return {
        ok: true,
        sandbox: {
          ...draft,
          extraWritePaths: nextExtraPaths,
          allowedLocalPorts: nextLocalPorts,
        },
      };
    };
    return () => {
      flushPendingRef.current = null;
    };
  });

  const handleRemoveLocalPort = (port: number) => {
    setAddPortError(null);
    onPatchDraft({ allowedLocalPorts: draft.allowedLocalPorts.filter((item) => item !== port) });
  };

  const defaultPaths = sandboxInspect?.defaultWritePaths ?? [];
  const cachePaths = sandboxInspect?.cacheWritePaths ?? [];
  const seatCoverage = sandboxInspect?.seatCoverage ?? [];
  const coverageSummary = useMemo(() => summarizeSeatCoverage(seatCoverage), [seatCoverage]);

  const renderCoverageRows = () => (
    <div className="library-sandbox-coverage-list" role="list">
      {seatCoverage.map((seat) => (
        <div
          key={seat.memberId}
          role="listitem"
          className={`library-sandbox-coverage-row${seat.writeBoundaryProtected ? "" : " library-sandbox-coverage-row--unprotected"}`}
          data-sandbox-seat={seat.memberId}
          data-protected={seat.writeBoundaryProtected ? "true" : "false"}
          data-reason={seat.reasonCode}
        >
          <div className="library-sandbox-coverage-seat">
            <div className="library-sandbox-coverage-seat-main">
              <span className="library-sandbox-coverage-name">{seat.memberName}</span>
              {seat.readOnly && (
                <span className="library-sandbox-coverage-ro">
                  {t("library.sandbox.coverageReadOnlyTag", "只读")}
                </span>
              )}
              <span className="library-sandbox-coverage-engine sp-mono">{seat.engineLabel}</span>
            </div>
            <span className="library-sandbox-coverage-reason">
              {seatCoverageReasonText(seat.reasonCode)}
            </span>
          </div>
          <StatusBadge
            className={`library-sandbox-coverage-badge${seat.writeBoundaryProtected ? "" : " library-sandbox-coverage-badge--warn"}`}
            tone={seat.writeBoundaryProtected ? "ok" : "waiting"}
          >
            {seat.writeBoundaryProtected
              ? t("library.sandbox.coverageProtectedBadge", "新会话受保护")
              : t("library.sandbox.coverageUnprotectedBadge", "未受写边界限制")}
          </StatusBadge>
        </div>
      ))}
    </div>
  );

  const innerContent = detail.rootMissing ? (
    <Notice
      tone="warn"
      text={t("library.detail.rootMissingLocked", "原工作区根目录无法访问，请先在下方重绑根目录后再编辑此区块。")}
    />
  ) : (
    <div className="library-sandbox-body" data-sandbox-card="">
      {coverageSummary.total === 0 && (
        <p className="library-sandbox-honest-note">
          {t(
            "library.sandbox.honestShortNote",
            "文件写边界按已保存策略对新启动或重绑的托管 CLI 会话生效，运行中的旧会话需重启；桌面应用与自有隔离引擎不受此项限制，端口与外网策略仍按设置生效。",
          )}
        </p>
      )}

      {unsupported && (
        <Notice
          tone="info"
          text={
            sandboxInspect.reason && !/sandbox-exec/i.test(sandboxInspect.reason)
              ? sandboxInspect.reason
              : t(
                  "library.sandbox.platformProxyFallback",
                  "当前环境由底层引擎原生权限与本机代理层约束；下方端口与外网策略仍实时生效。",
                )
          }
        />
      )}

      {coverageSummary.total > 0 && (
        <div
          className={`library-sandbox-coverage${coverageSummary.unprotectedCount > 0 ? " library-sandbox-coverage--warn" : ""}`}
          data-sandbox-coverage=""
          data-sandbox-coverage-state={coverageSummary.state}
        >
          <div className="library-sandbox-coverage-head">
            <span className="library-sandbox-coverage-title">
              {t("library.sandbox.coverageTitle", "已保存策略的成员写边界预计覆盖")}
            </span>
            <StatusBadge
              className={coverageSummary.unprotectedCount > 0 ? "library-sandbox-coverage-badge--warn" : ""}
              tone={coverageSummary.state === "all-protected" ? "ok" : "waiting"}
            >
              {coverageSummary.state === "all-protected"
                ? t("library.sandbox.coverageSummaryAll", "全部 {total} 位受保护（新会话生效）", {
                    total: coverageSummary.total,
                  })
                : coverageSummary.state === "none-protected"
                  ? t("library.sandbox.coverageSummaryNone", "0 / {total} 受文件写边界保护", {
                      total: coverageSummary.total,
                    })
                  : t(
                      "library.sandbox.coverageSummaryPartial",
                      "{protected} / {total} 受保护，{unprotected} 位未受保护",
                      {
                        protected: coverageSummary.protectedCount,
                        total: coverageSummary.total,
                        unprotected: coverageSummary.unprotectedCount,
                      },
                    )}
            </StatusBadge>
          </div>

          {coverageSummary.unprotectedCount > 0 ? (
            <div className="library-sandbox-coverage-alert" role="status">
              <Notice
                tone="warn"
                quiet
                text={
                  coverageSummary.state === "none-protected"
                    ? t(
                        "library.sandbox.coverageAllUnprotectedWarn",
                        "当前全部 {total} 位成员均不受文件写边界限制（已运行会话亦不受限）。",
                        { total: coverageSummary.total },
                      )
                    : t(
                        "library.sandbox.coveragePartialWarn",
                        "其中 {unprotected} 位成员不受文件写边界限制（如桌面应用或使用自有隔离的引擎）；已运行会话需重启才按新策略生效。",
                        { unprotected: coverageSummary.unprotectedCount },
                      )
                }
              />
            </div>
          ) : (
            <p className="library-sandbox-honest-note">
              {t(
                "library.sandbox.lifecycleHint",
                "保存后仅对之后新启动或续接的会话生效；已运行中的会话不受影响，需重启后生效。",
              )}
            </p>
          )}

          {coverageSummary.state === "partial" ? (
            renderCoverageRows()
          ) : (
            <details className="library-sandbox-coverage-details" data-sandbox-coverage-collapsed="">
              <summary className="library-sandbox-readonly-summary">
                <span>
                  {t("library.sandbox.coverageDetailsToggle", "查看全部 {total} 位成员明细", {
                    total: coverageSummary.total,
                  })}
                </span>
                <span className="sp-meta">{coverageSummary.total}</span>
              </summary>
              <div className="library-sandbox-readonly-body">{renderCoverageRows()}</div>
            </details>
          )}
        </div>
      )}

      {/* Lock 1: File Scope */}
      <Field
        label={t("library.sandbox.fileScopeLabel", "文件访问范围")}
        htmlFor={`${idPrefix}-file-scope-workspace`}
        helpTip={
          <HelpTip
            fieldLabel={t("library.sandbox.fileScopeLabel", "文件访问范围")}
            content={t(
              "library.sandbox.fileScopeHint",
              "仅当前工作区默认放开工作区、关联仓与内部 worktree，并保护密钥库与 .git/hooks；只读席位在任意档位均强制锁读。",
            )}
          />
        }
      >
        <PaperSegmented<SandboxFileScope>
          idPrefix={`${idPrefix}-file-scope`}
          fullWidth
          overflow="wrap"
          ariaLabel={t("library.sandbox.fileScopeLabel", "文件访问范围")}
          options={fileScopeOptions}
          value={draft.fileScope}
          disabled={controlsDisabled}
          onChange={(fileScope) => {
            if (fileScope !== "workspace-plus") {
              setPendingPath("");
              setAddPathError(null);
              onPatchDraft({ fileScope, extraWritePaths: [] });
            } else {
              onPatchDraft({ fileScope });
            }
          }}
        />
      </Field>

      {draft.fileScope === "workspace-plus" && (
        <Field
          htmlFor={extraDirInputId}
          reserveMessageSlot
          label={
            <span className="library-sandbox-extra-label">
              <span>{t("library.sandbox.extraPathsLabelShort", "额外允许写入目录")}</span>
              <span className="library-sandbox-extra-count sp-mono">
                {draft.extraWritePaths.length} / {MAX_EXTRA_WRITE_PATHS}
              </span>
            </span>
          }
          helpTip={
            <HelpTip
              fieldLabel={t("library.sandbox.extraPathsLabelShort", "额外允许写入目录")}
              content={t(
                "library.sandbox.extraPathsHint",
                "仅接受本机已存在的绝对目录路径；根目录、/Volumes 及 ~/.hikoo 等敏感目录会被后端拒绝。",
              )}
            />
          }
          error={addPathError ?? undefined}
        >
          <div className="library-sandbox-extra-wrap">
            {draft.extraWritePaths.length === 0 ? (
              <p className="sp-meta" style={{ margin: 0 }}>
                {t(
                  "library.sandbox.extraPathsEmptyV2",
                  "尚未添加额外允许写入目录，可在此选择或由项目组发起越界申请一键批准追加。",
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
              <div className="library-sandbox-add-picker">
                <DirectoryPickerField
                  id={extraDirInputId}
                  invalid={Boolean(addPathError)}
                  value={pendingPath}
                  title={t("library.sandbox.addDirTitle", "选择额外允许写入目录")}
                  placeholder={t("library.sandbox.addDirPh", "选择或输入额外允许写入的绝对目录路径…")}
                  chooseLabel={t("library.action.chooseDir", "选择目录…")}
                  disabled={controlsDisabled || draft.extraWritePaths.length >= MAX_EXTRA_WRITE_PATHS}
                  onChange={(val) => {
                    setPendingPath(val);
                    if (addPathError) setAddPathError(null);
                  }}
                  onEnter={(val) => {
                    if (val.trim()) tryAddExtraPath(val);
                  }}
                  onPick={(chosen) => {
                    tryAddExtraPath(chosen);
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
      )}

      {/* Lock 2: Local Ports & Egress */}
      <div className="library-sandbox-net-group">
        <Field
          label={t("library.sandbox.localPortLabel", "本机端口策略")}
          htmlFor={`${idPrefix}-port-mode-restricted`}
          helpTip={
            <HelpTip
              fieldLabel={t("library.sandbox.localPortLabel", "本机端口策略")}
              content={t(
                "library.sandbox.localPortHint",
                "受控端口仅放行 Hikoo 必要端口、本工作区已登记服务端口与下方白名单端口，拦截本机其他敏感端口。",
              )}
            />
          }
        >
          <PaperSegmented<SandboxLocalPortMode>
            idPrefix={`${idPrefix}-port-mode`}
            fullWidth
            overflow="wrap"
            ariaLabel={t("library.sandbox.localPortLabel", "本机端口策略")}
            options={localPortOptions}
            value={draft.localPortMode}
            disabled={controlsDisabled}
            onChange={(localPortMode) => onPatchDraft({ localPortMode })}
          />
        </Field>

        {draft.localPortMode === "restricted" && (
          <Field
            htmlFor={portInputId}
            reserveMessageSlot
            label={
              <span className="library-sandbox-extra-label">
                <span>{t("library.sandbox.allowedPortsLabel", "已批准本机端口白名单")}</span>
                <span className="library-sandbox-extra-count sp-mono">
                  {draft.allowedLocalPorts.length} / {MAX_ALLOWED_LOCAL_PORTS}
                </span>
              </span>
            }
            error={addPortError ?? undefined}
          >
            <div className="library-sandbox-extra-wrap">
              {draft.allowedLocalPorts.length > 0 && (
                <div className="library-sandbox-port-chips" role="list">
                  {draft.allowedLocalPorts.map((port) => (
                    <span key={port} role="listitem" className="library-sandbox-port-chip sp-mono">
                      <span>{port}</span>
                      <button
                        type="button"
                        className="library-sandbox-chip-remove"
                        disabled={controlsDisabled}
                        aria-label={t("library.sandbox.removePortAria", "移除端口 {port}", { port })}
                        onClick={() => handleRemoveLocalPort(port)}
                      >
                        ×
                      </button>
                    </span>
                  ))}
                </div>
              )}

              <div className="library-sandbox-port-add-row">
                <input
                  id={portInputId}
                  type="number"
                  min={1}
                  max={65535}
                  className="sp-input sp-mono library-sandbox-port-input"
                  value={pendingPort}
                  disabled={controlsDisabled || draft.allowedLocalPorts.length >= MAX_ALLOWED_LOCAL_PORTS}
                  aria-invalid={addPortError ? "true" : undefined}
                  placeholder={t("library.sandbox.addPortPh", "输入端口号（如 5432、6379）")}
                  onChange={(e) => {
                    setPendingPort(e.target.value);
                    if (addPortError) setAddPortError(null);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && pendingPort.trim()) {
                      e.preventDefault();
                      tryAddLocalPort(pendingPort);
                    }
                  }}
                />
                <Button
                  size="small"
                  disabled={
                    controlsDisabled ||
                    !pendingPort.trim() ||
                    draft.allowedLocalPorts.length >= MAX_ALLOWED_LOCAL_PORTS
                  }
                  onClick={() => tryAddLocalPort(pendingPort)}
                >
                  {t("library.sandbox.addPortBtn", "添加端口")}
                </Button>
              </div>
            </div>
          </Field>
        )}

        <Field
          label={t("library.sandbox.egressLabel", "外网访问策略")}
          htmlFor={`${idPrefix}-egress-mode`}
          helpTip={
            <HelpTip
              fieldLabel={t("library.sandbox.egressLabel", "外网访问策略")}
              content={t(
                "library.sandbox.egressHint",
                "默认跟随代理页全局外网设置；可针对本工作区单独覆盖为强制经代理或完全断外网。",
              )}
            />
          }
        >
          <Select
            id={`${idPrefix}-egress-mode`}
            ariaLabel={t("library.sandbox.egressLabel", "外网访问策略")}
            options={egressModeOptions}
            value={draft.egressMode ?? "global"}
            disabled={controlsDisabled}
            onChange={(val) =>
              onPatchDraft({
                egressMode: val === "global" ? null : (val as SandboxEgressMode),
              })
            }
          />
        </Field>

        <div className="library-sandbox-domains-disclosure">
          <button
            type="button"
            className="library-sandbox-disclosure-btn"
            aria-expanded={domainsOpen}
            onClick={() => setDomainsOpen((v) => !v)}
          >
            <span>
              {t("library.sandbox.allowedDomainsToggle", "工作区允许域名白名单（可选）")}
              {draft.allowedDomains.length > 0 ? ` (${draft.allowedDomains.length})` : ""}
            </span>
            <span className="sp-meta">{domainsOpen ? t("library.action.collapse", "收起") : t("library.action.expand", "展开")}</span>
          </button>

          {domainsOpen && (
            <Field
              htmlFor={domainsInputId}
              hint={t(
                "library.sandbox.allowedDomainsHint",
                "留空则沿用全局域名白名单；支持 *.example.com（逗号或换行分隔，全局黑名单始终优先拦截）。",
              )}
            >
              <textarea
                id={domainsInputId}
                className="sp-textarea sp-mono library-sandbox-domains-textarea"
                rows={2}
                disabled={controlsDisabled}
                value={domainsText}
                placeholder={t("library.sandbox.allowedDomainsPh", "例如：*.github.com, api.openai.com")}
                onChange={(e) => {
                  const nextText = e.target.value;
                  setDomainsText(nextText);
                  onPatchDraft({ allowedDomains: parseDomainInputs(nextText) });
                }}
              />
            </Field>
          )}
        </div>
      </div>

      {/* Collapsible read-only whitelist preview */}
      {draft.fileScope !== "full-machine" && (defaultPaths.length > 0 || cachePaths.length > 0 || inspectError) && (
        <details className="library-sandbox-readonly-details">
          <summary className="library-sandbox-readonly-summary">
            <span>{t("library.sandbox.defaultPathsLabel", "默认写白名单（只读）")}</span>
            <span className="sp-meta">
              {defaultPaths.length + cachePaths.length}
            </span>
          </summary>
          <div className="library-sandbox-readonly-body">
            {inspectError && !sandboxInspect ? (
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
                {[...defaultPaths, ...cachePaths].map((p) => (
                  <div key={p} className="library-sandbox-path-row library-sandbox-path-row--readonly">
                    <span className="library-sandbox-path-text sp-mono" title={p}>
                      {p}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </details>
      )}
    </div>
  );

  if (embedded) {
    return <div className="library-embedded-section">{innerContent}</div>;
  }

  return (
    <ConfigSectionCard
      dirty={dirty && !controlsDisabled}
      title={t("library.sandbox.cardTitle", "工作区安全沙箱策略")}
    >
      {innerContent}
    </ConfigSectionCard>
  );
});
