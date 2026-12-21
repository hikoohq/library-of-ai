import { useEffect, useId, useState } from "react";
import {
  Button,
  DirectoryPickerField,
  Field,
  LightDialog,
  Notice,
  focusFormField,
  usePaperToast,
  useUiBridge,
  useUiLocale,
} from "@hikoo-core/ai-weaver-ui/react";
import { t } from "../i18n.js";
import {
  cloneResultNotice,
  cowPolicyLabel,
  errorText,
  type CloneResult,
  type WorkspaceDetailData,
} from "../library-types.js";
import { validateCloneRelativePath } from "../library-validation.js";

function suggestTargetPath(sourcePath: string): string {
  const trimmed = sourcePath.trim().replace(/[\\/]+$/, "");
  const name = trimmed.split(/[\\/]/).filter(Boolean).at(-1);
  return name ? `materials/${name}` : "";
}

function targetPathValidationMessage(raw: string, showEmpty: boolean): string | undefined {
  const issue = validateCloneRelativePath(raw);
  if (issue === "empty") {
    return showEmpty ? t("library.clone.targetRequired", "请填写工作区内目标相对路径。") : undefined;
  }
  if (issue === "absolute") {
    return t("library.clone.errAbsolute", "目标路径必须是工作区内的相对路径（例如 materials/dataset），不能填写绝对路径。");
  }
  if (issue === "escape") {
    return t("library.clone.errEscape", "目标路径不能包含「..」或指向当前目录「.」。");
  }
  if (issue === "reserved") {
    return t("library.clone.errReserved", "目标路径不能指向保留目录 .hikoo 或 .git。");
  }
  return undefined;
}

export function CloneMaterialDrawer({
  open,
  openSeq,
  detail,
  onClose,
  onCloned,
}: {
  open: boolean;
  openSeq: number;
  detail?: WorkspaceDetailData;
  onClose: () => void;
  onCloned: (workspaceId: string, result: CloneResult) => void;
}) {
  useUiLocale();
  const bridge = useUiBridge();
  const toast = usePaperToast();
  const idPrefix = useId();
  const [sourcePath, setSourcePath] = useState("");
  const [targetPath, setTargetPath] = useState("");
  const [targetEdited, setTargetEdited] = useState(false);
  const [busy, setBusy] = useState(false);
  const [submitAttempted, setSubmitAttempted] = useState(false);

  useEffect(() => {
    if (!open) return;
    setSourcePath("");
    setTargetPath("");
    setTargetEdited(false);
    setSubmitAttempted(false);
    setBusy(false);
  }, [open, openSeq]);

  const handleSourceChange = (next: string) => {
    setSourcePath(next);
    if (!targetEdited) setTargetPath(suggestTargetPath(next));
  };

  const targetError = targetPathValidationMessage(targetPath, submitAttempted);

  const handleSubmit = async () => {
    if (!bridge || !detail || busy) return;
    setSubmitAttempted(true);
    if (!sourcePath.trim()) {
      toast.push({ tone: "error", text: t("library.clone.sourceRequired", "请先选择源资料目录。") });
      focusFormField(`${idPrefix}-source`);
      return;
    }
    const targetErr = targetPathValidationMessage(targetPath, true);
    if (targetErr) {
      toast.push({ tone: "error", text: targetErr });
      focusFormField(`${idPrefix}-target`);
      return;
    }
    setBusy(true);
    try {
      const targetWorkspaceId = detail.id;
      const result = await bridge.invoke<CloneResult>("workspaces.clone", {
        workspaceId: targetWorkspaceId,
        sourcePath: sourcePath.trim(),
        targetPath: targetPath.trim(),
      });
      const notice = cloneResultNotice(result);
      toast.push({
        tone: notice.tone,
        ...(notice.title ? { title: notice.title } : {}),
        text: notice.text,
        ...(notice.tone === "ok" ? { sound: "stamp" as const } : {}),
      });
      onCloned(targetWorkspaceId, result);
    } catch (err) {
      toast.push({ tone: "error", text: errorText(err) });
    } finally {
      setBusy(false);
    }
  };

  const hasDraft = Boolean(sourcePath.trim() || targetPath.trim());

  return (
    <LightDialog
      open={open && Boolean(detail)}
      onClose={onClose}
      size="md"
      busy={busy}
      closeOnBackdrop={!hasDraft}
      eyebrow={t("library.clone.eyebrow", "大资料零拷贝 · 工作区")}
      title={detail ? t("library.clone.title", "零拷贝资料到「{name}」", { name: detail.name }) : undefined}
      footer={
        <>
          <Button size="small" disabled={busy} onClick={onClose}>
            {t("library.clone.close", "关闭")}
          </Button>
          <Button size="small" variant="primary" type="submit" form="clone-drawer-form" busy={busy}>
            {t("library.clone.submit", "创建副本")}
          </Button>
        </>
      }
    >
      <div className="library-drawer-form">
        <form
          className="sp-form"
          id="clone-drawer-form"
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            void handleSubmit();
          }}
        >
          <Notice
            tone="info"
            text={
              detail?.workspace.cowPolicy === "copy"
                ? t(
                    "library.clone.infoCopy",
                    "当前工作区策略为「{policy}」，本次将执行标准复制且绝不覆盖已有目录。",
                    { policy: cowPolicyLabel("copy") },
                  )
                : t(
                    "library.clone.infoAuto",
                    "优先通过文件系统写时复制（macOS APFS / Linux reflink）为大资料目录建可写副本；若卷不支持或跨卷，将透明降级为普通复制并提示，绝不覆盖已有目录。",
                  )
            }
          />
          <Field
            label={t("library.clone.sourceLabel", "源资料目录")}
            htmlFor={`${idPrefix}-source`}
            required
            reserveMessageSlot
            error={submitAttempted && !sourcePath.trim() ? t("library.clone.sourceRequired", "请先选择源资料目录。") : undefined}
          >
            <DirectoryPickerField
              id={`${idPrefix}-source`}
              invalid={Boolean(submitAttempted && !sourcePath.trim())}
              value={sourcePath}
              title={t("library.clone.sourceChooseTitle", "选择要零拷贝的大资料目录")}
              placeholder={t("library.clone.sourcePh", "选择本地大资料或数据集目录")}
              chooseLabel={t("library.clone.sourceChooseBtn", "选择源目录…")}
              onChange={handleSourceChange}
            />
          </Field>
          <Field
            label={t("library.clone.targetLabel", "工作区内目标相对路径")}
            htmlFor={`${idPrefix}-target`}
            required
            reserveMessageSlot
            hint={t("library.clone.targetHint", "落盘在当前工作区根目录下，不能填绝对路径、「..」或指向 .hikoo / .git 及已存在的目录。")}
            error={targetError}
          >
            <input
              id={`${idPrefix}-target`}
              className="sp-input sp-input--mono"
              name="targetPath"
              value={targetPath}
              required
              aria-invalid={targetError ? "true" : undefined}
              placeholder={t("library.clone.targetPh", "例如 materials/dataset")}
              onChange={(event) => {
                const next = event.target.value;
                setTargetPath(next);
                setTargetEdited(next.trim().length > 0);
              }}
            />
          </Field>
        </form>
      </div>
    </LightDialog>
  );
}
