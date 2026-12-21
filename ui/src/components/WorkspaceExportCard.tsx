import { memo, useEffect, useRef, useState } from "react";
import {
  Button,
  ConfigSectionCard,
  DirectoryPickerField,
  Field,
  HelpTip,
  LightDialog,
  Notice,
  usePaperToast,
  useUiBridge,
  useUiLocale,
} from "@hikoo-core/ai-weaver-ui/react";
import { t } from "../i18n.js";
import { errorText, type WorkspaceDetailData } from "../library-types.js";
import { reconcileExportSelections } from "../library-validation.js";

export interface WorkspaceExportCardProps {
  detail: WorkspaceDetailData;
  excludesDirty?: boolean;
  onEditExcludes: () => void;
  onRefreshEntries?: () => void;
  onExported: (fileCount: number) => void;
}

export const WorkspaceExportCard = memo(function WorkspaceExportCard({
  detail,
  excludesDirty = false,
  onEditExcludes,
  onRefreshEntries,
  onExported,
}: WorkspaceExportCardProps) {
  useUiLocale();
  const bridge = useUiBridge();
  const toast = usePaperToast();

  const [selections, setSelections] = useState<string[]>([]);
  const selectionsRef = useRef<string[]>(selections);
  selectionsRef.current = selections;
  const [destination, setDestination] = useState("");
  const [exportBusy, setExportBusy] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  const [confirmStaleExcludes, setConfirmStaleExcludes] = useState(false);

  const lastWsIdRef = useRef<string | null>(null);
  const lastEntriesKeyRef = useRef<string>("");

  const entries = detail.entries ?? [];
  const entriesKey = entries.join("\0");

  useEffect(() => {
    if (lastWsIdRef.current !== detail.id) {
      lastWsIdRef.current = detail.id;
      lastEntriesKeyRef.current = entriesKey;
      const initial = entries.filter((p) => p === "docs" || p === "worktrees");
      selectionsRef.current = initial;
      setSelections(initial);
      setExportError(null);
      setConfirmStaleExcludes(false);
      return;
    }
    if (lastEntriesKeyRef.current === entriesKey) return;
    lastEntriesKeyRef.current = entriesKey;
    const { selections: next, removed } = reconcileExportSelections(selectionsRef.current, entries);
    selectionsRef.current = next;
    setSelections(next);
    if (removed.length > 0) {
      toast.push({
        tone: "info",
        text: t(
          "library.export.removedStale",
          "清单已同步更新，以下不再存在的目录已自动取消勾选：{items}",
          { items: removed.join("、") },
        ),
      });
    }
  }, [detail.id, entries, entriesKey, toast]);

  if (detail.rootMissing) return null;

  const excludes = detail.workspace.exportExcludes ?? [];

  const toggleSelection = (entry: string, checked: boolean) => {
    setExportError(null);
    setSelections((prev) =>
      checked ? (prev.includes(entry) ? prev : [...prev, entry]) : prev.filter((item) => item !== entry),
    );
  };

  const runExport = async () => {
    if (!bridge || exportBusy) return;
    setExportBusy(true);
    setExportError(null);
    try {
      const result = await bridge.invoke<{ files: string[]; skipped: string[] }>("workspaces.export", {
        workspaceId: detail.id,
        selections,
        destination: destination.trim(),
      });
      toast.push({
        tone: "ok",
        title: t("library.export.exportedTitle", "已导出 {count} 个文件", { count: result.files.length }),
        text: result.skipped.length
          ? t("library.export.exportedSkipped", "已按规则安全跳过：{items}", { items: result.skipped.join(", ") })
          : t("library.export.exportedNone", "没有需要跳过的条目。"),
        sound: "stamp",
      });
      onExported(result.files.length);
    } catch (err) {
      const msg = errorText(err);
      setExportError(msg);
      toast.push({ tone: "error", text: msg });
    } finally {
      setExportBusy(false);
    }
  };

  const handleExportSubmit = () => {
    if (!bridge || exportBusy || selections.length === 0 || !destination.trim()) return;
    if (excludesDirty) {
      setConfirmStaleExcludes(true);
      return;
    }
    void runExport();
  };

  return (
    <ConfigSectionCard
      title={t("library.export.title", "安全导出 · {name}", { name: detail.name })}
      actions={
        <>
          <HelpTip
            fieldLabel={t("library.export.title", "安全导出 · {name}", { name: detail.name })}
            content={t(
              "library.export.notice",
              "保留所选目录结构，始终强制排除 .hikoo/harness 成员登录材料、browsers 浏览器资料与外部软链接。",
            )}
          />
          {onRefreshEntries && (
            <Button size="small" variant="quiet" onClick={onRefreshEntries}>
              {t("library.export.refreshEntries", "刷新清单")}
            </Button>
          )}
          <Button size="small" variant="quiet" onClick={onEditExcludes}>
            {t("library.action.adjustExcludes", "调整过滤规则")}
          </Button>
        </>
      }
    >
      <form
        className="sp-form"
        onSubmit={(event) => {
          event.preventDefault();
          handleExportSubmit();
        }}
      >
        {excludesDirty && (
          <Notice
            tone="warn"
            text={t(
              "library.export.excludesDirtyWarn",
              "上方「导出排除规则」存在未保存修改。现在导出将沿用上次已保存的旧规则，可能会多带出文件；建议先点击底部「保存」后再导出。",
            )}
            actions={
              <Button size="small" variant="quiet" onClick={onEditExcludes}>
                {t("library.action.adjustExcludes", "调整过滤规则")}
              </Button>
            }
          />
        )}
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
          {entries.length > 0 ? (
            <div className="library-export-checks">
              {entries.map((entry) => (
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
            onChange={(val) => {
              setExportError(null);
              setDestination(val);
            }}
          />
        </Field>
        {exportError && <Notice tone="error" text={exportError} />}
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

      <LightDialog
        open={confirmStaleExcludes}
        onClose={() => {
          if (!exportBusy) setConfirmStaleExcludes(false);
        }}
        size="sm"
        busy={exportBusy}
        title={t("library.export.excludesDirtyTitle", "导出排除规则尚未保存")}
        footer={
          <>
            <Button
              size="small"
              variant="quiet"
              disabled={exportBusy}
              onClick={() => {
                setConfirmStaleExcludes(false);
                void runExport();
              }}
            >
              {t("library.export.excludesDirtyProceed", "仍按已保存旧规则导出")}
            </Button>
            <Button
              size="small"
              variant="primary"
              disabled={exportBusy}
              onClick={() => {
                setConfirmStaleExcludes(false);
                onEditExcludes();
              }}
            >
              {t("library.export.excludesDirtyBack", "先返回保存排除规则（推荐）")}
            </Button>
          </>
        }
      >
        <p style={{ margin: 0 }}>
          {t(
            "library.export.excludesDirtyText",
            "你已修改导出排除规则但尚未保存，现在执行导出将按已保存的旧规则运行，可能多带出敏感或不需要的文件。本次不会自动保存工作区的其他未保存改动。",
          )}
        </p>
      </LightDialog>
    </ConfigSectionCard>
  );
});
