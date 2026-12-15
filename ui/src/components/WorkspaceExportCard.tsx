import { memo, useEffect, useState } from "react";
import {
  Button,
  ConfigSectionCard,
  DirectoryPickerField,
  Field,
  Notice,
  SaveBoundaryPill,
  useUiBridge,
  useUiLocale,
} from "@hikoo-core/ai-weaver-ui/react";
import { t } from "../i18n.js";
import { errorText, type NoticeMessage, type WorkspaceDetailData } from "../library-types.js";

export interface WorkspaceExportCardProps {
  detail: WorkspaceDetailData;
  onEditExcludes: () => void;
  onExported: (fileCount: number) => void;
}

export const WorkspaceExportCard = memo(function WorkspaceExportCard({
  detail,
  onEditExcludes,
  onExported,
}: WorkspaceExportCardProps) {
  useUiLocale();
  const bridge = useUiBridge();

  const [selections, setSelections] = useState<string[]>([]);
  const [destination, setDestination] = useState("");
  const [exportBusy, setExportBusy] = useState(false);
  const [exportFeedback, setExportFeedback] = useState<NoticeMessage | null>(null);

  useEffect(() => {
    setSelections((detail.entries ?? []).filter((p) => p === "docs" || p === "worktrees"));
    setExportFeedback(null);
  }, [detail.id]);

  if (detail.rootMissing) return null;

  const excludes = detail.workspace.exportExcludes ?? [];

  const toggleSelection = (entry: string, checked: boolean) => {
    setSelections((prev) =>
      checked ? (prev.includes(entry) ? prev : [...prev, entry]) : prev.filter((item) => item !== entry),
    );
  };

  const handleExport = async () => {
    if (!bridge || exportBusy) return;
    setExportBusy(true);
    setExportFeedback(null);
    try {
      const result = await bridge.invoke<{ files: string[]; skipped: string[] }>("workspaces.export", {
        workspaceId: detail.id,
        selections,
        destination: destination.trim(),
      });
      setExportFeedback({
        tone: "ok",
        title: t("library.export.exportedTitle", "已导出 {count} 个文件", { count: result.files.length }),
        text: result.skipped.length
          ? t("library.export.exportedSkipped", "已按规则安全跳过：{items}", { items: result.skipped.join(", ") })
          : t("library.export.exportedNone", "没有需要跳过的条目。"),
      });
      onExported(result.files.length);
    } catch (err) {
      setExportFeedback({ tone: "error", text: errorText(err) });
    } finally {
      setExportBusy(false);
    }
  };

  return (
    <ConfigSectionCard
      title={t("library.export.title", "安全导出 · {name}", { name: detail.name })}
      badge={<SaveBoundaryPill state="instant" label={t("library.pill.exportSafe", "安全隔离导出")} />}
      actions={
        <Button size="small" variant="quiet" onClick={onEditExcludes}>
          {t("library.action.adjustExcludes", "调整过滤规则")}
        </Button>
      }
    >
      <form
        className="sp-form"
        onSubmit={(event) => {
          event.preventDefault();
          void handleExport();
        }}
      >
        <Notice
          tone="info"
          text={t(
            "library.export.notice",
            "保留所选目录结构，始终强制排除 .hikoo/harness 成员登录材料、browsers 浏览器资料与外部软链接。",
          )}
        />
        {excludes.length > 0 && (
          <Field label={t("library.detail.factExcludes", "导出过滤规则")}>
            <div className="library-entries-chips">
              {excludes.map((rule) => (
                <span className="library-entry-chip" key={rule}>
                  {rule}
                </span>
              ))}
            </div>
          </Field>
        )}
        <Field label={t("library.detail.entriesCard", "工作区根目录内容")} required>
          {detail.entries.length > 0 ? (
            <div className="library-export-checks">
              {detail.entries.map((entry) => (
                <label className="sp-check" key={entry}>
                  <input
                    type="checkbox"
                    value={entry}
                    checked={selections.includes(entry)}
                    onChange={(e) => toggleSelection(entry, e.target.checked)}
                  />
                  <span className="sp-mono">{entry}</span>
                </label>
              ))}
            </div>
          ) : (
            <p className="sp-meta">{t("library.detail.noEntries", "工作区根目录为空。")}</p>
          )}
        </Field>
        <Field label={t("library.export.destDirLabel", "导出目标目录")} required>
          <DirectoryPickerField
            value={destination}
            title={t("library.action.chooseDir", "选择目录…")}
            placeholder="/path/to/export"
            createDirectory
            chooseLabel={t("library.action.chooseDir", "选择目录…")}
            onChange={setDestination}
          />
        </Field>
        {exportFeedback && (
          <Notice tone={exportFeedback.tone} title={exportFeedback.title} text={exportFeedback.text} />
        )}
        <div className="sp-form-actions">
          <Button
            size="small"
            variant="primary"
            type="submit"
            busy={exportBusy}
            disabled={selections.length === 0 || !destination.trim()}
          >
            {t("library.action.startExport", "开始安全导出")}
          </Button>
        </div>
      </form>
    </ConfigSectionCard>
  );
});
