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
} from "@hikoo-core/ai-weaver-ui/react";
import {
  cloneResultNotice,
  cowPolicyLabel,
  errorText,
  type CloneResult,
  type WorkspaceDetailData,
} from "../library-types.js";

function suggestTargetPath(sourcePath: string): string {
  const trimmed = sourcePath.trim().replace(/[\\/]+$/, "");
  const name = trimmed.split(/[\\/]/).filter(Boolean).at(-1);
  return name ? `materials/${name}` : "";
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

  const handleSubmit = async () => {
    if (!bridge || !detail || busy) return;
    setSubmitAttempted(true);
    if (!sourcePath.trim()) {
      toast.push({ tone: "error", text: "请先选择源资料目录。" });
      focusFormField(`${idPrefix}-source`);
      return;
    }
    if (!targetPath.trim()) {
      toast.push({ tone: "error", text: "请填写工作区内目标相对路径。" });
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
      eyebrow="大资料零拷贝 · 友AI之馆"
      title={detail ? `零拷贝资料到「${detail.name}」` : undefined}
      footer={
        <>
          <Button size="small" disabled={busy} onClick={onClose}>关闭</Button>
          <Button size="small" variant="primary" type="submit" form="clone-drawer-form" busy={busy}>创建副本</Button>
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
                ? `当前工作区策略为「${cowPolicyLabel("copy")}」，本次将执行标准复制且绝不覆盖已有目录。`
                : "优先通过文件系统写时复制（macOS APFS / Linux reflink）为大资料目录建可写副本；若卷不支持或跨卷，将透明降级为普通复制并提示，绝不覆盖已有目录。"
            }
          />
          <Field
            label="源资料目录"
            htmlFor={`${idPrefix}-source`}
            required
            reserveMessageSlot
            error={submitAttempted && !sourcePath.trim() ? "请先选择源资料目录。" : undefined}
          >
            <DirectoryPickerField
              id={`${idPrefix}-source`}
              invalid={Boolean(submitAttempted && !sourcePath.trim())}
              value={sourcePath}
              title="选择要零拷贝的大资料目录"
              placeholder="选择本地大资料或数据集目录"
              chooseLabel="选择源目录…"
              onChange={handleSourceChange}
            />
          </Field>
          <Field
            label="工作区内目标相对路径"
            htmlFor={`${idPrefix}-target`}
            required
            reserveMessageSlot
            hint="落盘在当前工作区根目录下，不能指向 .hikoo 或已存在的目录。"
            error={submitAttempted && !targetPath.trim() ? "请填写工作区内目标相对路径。" : undefined}
          >
            <input
              id={`${idPrefix}-target`}
              className="sp-input sp-input--mono"
              name="targetPath"
              value={targetPath}
              required
              aria-invalid={submitAttempted && !targetPath.trim() ? "true" : undefined}
              placeholder="例如 materials/dataset"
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
