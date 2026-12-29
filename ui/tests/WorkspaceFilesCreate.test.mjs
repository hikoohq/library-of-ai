import { getReactProps, installFakeDom } from "@hikoo-core/ai-weaver-ui/testing/dom";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build as esbuild } from "esbuild";

const weaverRequire = createRequire(import.meta.resolve("@hikoo-core/ai-weaver-ui/react"));
const resolveFromWeaver = (specifier) => pathToFileURL(weaverRequire.resolve(specifier)).href;

async function loadModelModule() {
  const resolveDir = fileURLToPath(new URL("../src", import.meta.url));
  const built = await esbuild({
    stdin: {
      contents: `
        export {
          ancestorDirsForPath,
          normalizeNewWorkspaceFilePath,
          isMarkdownRelativePath,
          buildCreatedFileReadState,
          pruneDirectoryCacheForRefresh,
          removeDirectorySubtreeCache,
        } from "./workspace-files-model.ts";
        export {
          EMPTY_BATCH_SELECTION,
          expandEvictedRolledUpParents,
          reconcileBatchSelection,
          toggleBatchSelection,
        } from "./workspace-batch-selection.ts";
        export { errorText } from "./library-types.ts";
      `,
      resolveDir,
      loader: "ts",
    },
    bundle: true,
    format: "esm",
    platform: "node",
    target: "es2022",
    write: false,
    plugins: [
      {
        name: "external-weaver",
        setup(b) {
          b.onResolve({ filter: /^@hikoo-core\/ai-weaver-ui(?:\/.*)?$/ }, ({ path }) => ({
            path: import.meta.resolve(path),
            external: true,
          }));
        },
      },
    ],
  });
  const url = "data:text/javascript;base64," + Buffer.from(built.outputFiles[0].contents).toString("base64");
  return import(url);
}

async function loadWorkspaceFilesPaneModule() {
  const resolveDir = fileURLToPath(new URL("../src", import.meta.url));
  const built = await esbuild({
    stdin: {
      contents: `
        export { WorkspaceFilesPane } from "./components/WorkspaceFilesPane.tsx";
      `,
      resolveDir,
      loader: "ts",
    },
    bundle: true,
    format: "esm",
    platform: "node",
    target: "es2022",
    jsx: "automatic",
    write: false,
    plugins: [
      {
        name: "external-react-weaver",
        setup(b) {
          b.onResolve({ filter: /^react(?:-dom)?(?:\/|$)/ }, ({ path }) => ({
            path: resolveFromWeaver(path),
            external: true,
          }));
          b.onResolve({ filter: /^@hikoo-core\// }, ({ path }) => ({
            path: import.meta.resolve(path),
            external: true,
          }));
        },
      },
    ],
  });
  const url = "data:text/javascript;base64," + Buffer.from(built.outputFiles[0].contents).toString("base64");
  return import(url);
}

describe("WorkspaceFilesPane new text file helpers & UX (#W1-5)", () => {
  it("validates relative file paths, computes ancestor dirs, rejects escapes/internals, and localizes ALREADY_EXISTS", async () => {
    const mod = await loadModelModule();

    assert.deepEqual(mod.normalizeNewWorkspaceFilePath("  README.md "), {
      ok: true,
      relativePath: "README.md",
      ancestorDirs: [],
    });
    assert.deepEqual(mod.normalizeNewWorkspaceFilePath("docs/specs/notes.md"), {
      ok: true,
      relativePath: "docs/specs/notes.md",
      ancestorDirs: ["docs", "docs/specs"],
    });
    assert.deepEqual(mod.normalizeNewWorkspaceFilePath("src\\.env.local"), {
      ok: true,
      relativePath: "src/.env.local",
      ancestorDirs: ["src"],
    });

    // Negative / boundary paths
    assert.deepEqual(mod.normalizeNewWorkspaceFilePath("   "), { ok: false, code: "EMPTY" });
    for (const bad of ["/etc/passwd", "docs/", "../escape.txt", "a/../b.txt", "a//b.txt", "a/./b.txt", "C:/x.txt", "a\0b.txt"]) {
      assert.deepEqual(mod.normalizeNewWorkspaceFilePath(bad), { ok: false, code: "INVALID_PATH" }, bad);
    }
    for (const internal of [".git/config", ".hikoo/state.json", "sub/node_modules/pkg.json"]) {
      assert.deepEqual(mod.normalizeNewWorkspaceFilePath(internal), { ok: false, code: "INTERNAL_PATH" }, internal);
    }

    // Created file read state preserves server etag & markdown detection
    const readState = mod.buildCreatedFileReadState(
      { relativePath: "docs/notes.md", name: "notes.md", size: 0, mtime: "2026-12-25T00:00:00Z", etag: "etag-1" },
      "",
    );
    assert.equal(readState.editable, true);
    assert.equal(readState.isMarkdown, true);
    assert.equal(readState.etag, "etag-1");
    assert.equal(readState.kind, "text");

    const conflictText = mod.errorText({ code: "ALREADY_EXISTS", details: { code: "WORKSPACE_FILE_ALREADY_EXISTS" } });
    assert.match(conflictText, /同名文件或目录已存在/);
  });

  it("interactive DOM: creates file in blank workspace with server etag, blocks overwrite, and triggers #167 unsaved draft guard", async () => {
    const [{ act, createElement }, { createRoot }, { DEFAULT_UI_PREFERENCES }, { motion }, { PaperToastProvider, UiBridgeProvider }, { WorkspaceFilesPane }] =
      await Promise.all([
        import(resolveFromWeaver("react")),
        import(resolveFromWeaver("react-dom/client")),
        import("@hikoo-core/ai-law-contracts"),
        import("@hikoo-core/ai-weaver-ui"),
        import("@hikoo-core/ai-weaver-ui/react"),
        loadWorkspaceFilesPaneModule(),
      ]);

    const { doc, window: win, container, restore } = installFakeDom();
    win.matchMedia = () => ({ matches: true, addEventListener() {}, removeEventListener() {} });

    const rProps = getReactProps;
    const flush = async (n = 8) => {
      for (let i = 0; i < n; i += 1) await Promise.resolve();
    };

    const createCalls = [];
    const writeCalls = [];
    const listCalls = [];
    const existingFiles = new Set();
    const bridge = {
      platform: "darwin",
      nodeId: "local",
      invoke: async (method, params) => {
        if (method === "workspaces.files.list") {
          listCalls.push(params);
          return {
            workspaceId: params.workspaceId,
            relativePath: params.relativePath ?? "",
            entries: [],
            hiddenCount: 0,
            truncated: false,
            repos: [],
            hasDocsDir: false,
          };
        }
        if (method === "workspaces.files.create") {
          createCalls.push(params);
          if (existingFiles.has(params.relativePath)) {
            const err = new Error("Already exists");
            err.code = "ALREADY_EXISTS";
            err.details = { code: "WORKSPACE_FILE_ALREADY_EXISTS" };
            throw err;
          }
          existingFiles.add(params.relativePath);
          return {
            relativePath: params.relativePath,
            name: params.relativePath.split("/").pop(),
            size: 0,
            mtime: "2026-12-25T00:00:00.000Z",
            etag: `etag:${params.relativePath}:1`,
          };
        }
        if (method === "workspaces.files.write") {
          writeCalls.push(params);
          return {
            relativePath: params.relativePath,
            size: params.content.length,
            mtime: "2026-12-25T00:01:00.000Z",
            etag: `etag:${params.relativePath}:2`,
          };
        }
        return {};
      },
      onEvent: () => () => {},
      getPreferences: async () => ({ ...DEFAULT_UI_PREFERENCES, motion: "reduced" }),
      setPreferences: async (p) => ({ ...DEFAULT_UI_PREFERENCES, motion: "reduced", ...p }),
      onPreferencesChange: () => () => {},
    };

    const detail = {
      id: "ws-empty",
      name: "Blank WS",
      rootPath: "/tmp/ws-empty",
      rootMissing: false,
      repos: [],
      workspace: { id: "ws-empty", name: "Blank WS", rootPath: "/tmp/ws-empty" },
    };

    const prevMotion = motion.get();
    motion.set("reduced");
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          createElement(UiBridgeProvider, {
            bridge,
            scrollbars: "native",
            children: createElement(PaperToastProvider, {
              children: createElement(WorkspaceFilesPane, {
                active: true,
                detail,
                focusDocsSeq: 0,
                refreshSignal: 0,
                onGoRebindRoot: () => {},
                onUnregister: () => {},
                onWorkspaceChanged: () => {},
              }),
            }),
          }),
        );
        await flush();
      });

      // 1) Blank workspace renders both toolbar & EmptyState "+ 新建文件" buttons.
      const newBtns = doc.body.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("新建文件"));
      assert.ok(newBtns.length >= 2, `expected toolbar and empty-state create buttons, got ${newBtns.length}`);

      // Open dialog from empty state button and create docs/notes.md
      await act(async () => {
        rProps(newBtns[1]).onClick();
        await flush();
      });
      const pathInput = doc.body.findAll((el) => el.tagName === "INPUT" && el.getAttribute("id") === "library-new-file-path")[0];
      assert.ok(pathInput, "expected new file path input inside LightDialog");
      await act(async () => {
        rProps(pathInput).onChange({ target: { value: "docs/notes.md" } });
        await flush();
      });
      const confirmCreateBtn = doc.body.findAll((el) => el.tagName === "BUTTON" && el.getAttribute("data-action") === "confirm-create-workspace-file")[0];
      assert.ok(confirmCreateBtn);
      await act(async () => {
        rProps(confirmCreateBtn).onClick();
        await flush();
      });

      assert.deepEqual(createCalls, [{ workspaceId: "ws-empty", relativePath: "docs/notes.md", content: "" }]);

      // 2) Editor immediately opens in edit mode with server etag; typing makes it dirty!
      const editor = doc.body.findAll((el) => el.tagName === "TEXTAREA")[0];
      assert.ok(editor, "expected newly created file to open directly in edit mode");
      await act(async () => {
        rProps(editor).onChange({ target: { value: "# Hello\n" } });
        await flush();
      });

      // 3) Clicking "+ 新建文件" while dirty MUST trigger #167 pendingDiscard ConfirmDialog FIRST!
      const toolbarNewBtn = doc.body.findAll((el) => el.tagName === "BUTTON" && el.getAttribute("data-action") === "new-workspace-file")[0];
      await act(async () => {
        rProps(toolbarNewBtn).onClick();
        await flush();
      });
      assert.match(doc.body.textContent, /放弃「notes\.md」的未保存改动/);
      assert.equal(doc.body.findAll((el) => el.getAttribute("id") === "library-new-file-path").length, 0);

      // Confirm discard -> opens New File dialog; trying duplicate "docs/notes.md" shows inline error and keeps dialog open
      const discardBtn = doc.body.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("放弃并离开"))[0];
      assert.ok(discardBtn);
      await act(async () => {
        rProps(discardBtn).onClick();
        await flush();
      });
      const pathInput2 = doc.body.findAll((el) => el.tagName === "INPUT" && el.getAttribute("id") === "library-new-file-path")[0];
      assert.ok(pathInput2);
      await act(async () => {
        rProps(pathInput2).onChange({ target: { value: "docs/notes.md" } });
        await flush();
      });
      const confirmCreateBtn2 = doc.body.findAll((el) => el.tagName === "BUTTON" && el.getAttribute("data-action") === "confirm-create-workspace-file")[0];
      await act(async () => {
        rProps(confirmCreateBtn2).onClick();
        await flush();
      });
      assert.match(doc.body.textContent, /同名文件或目录已存在/);
      assert.equal(doc.body.findAll((el) => el.getAttribute("id") === "library-new-file-path").length, 1);

      // Creating a dotfile (".env.local") must NOT flip showHidden to true (BEAR-1) and saving sends server etag
      const pathInput3 = doc.body.findAll((el) => el.tagName === "INPUT" && el.getAttribute("id") === "library-new-file-path")[0];
      await act(async () => {
        rProps(pathInput3).onChange({ target: { value: ".env.local" } });
        await flush();
      });
      const confirmCreateBtn3 = doc.body.findAll((el) => el.tagName === "BUTTON" && el.getAttribute("data-action") === "confirm-create-workspace-file")[0];
      await act(async () => {
        rProps(confirmCreateBtn3).onClick();
        await flush();
      });
      assert.equal(listCalls.some((c) => c.showHidden === true), false, "creating a dotfile must not force showHidden=true");
      const editor2 = doc.body.findAll((el) => el.tagName === "TEXTAREA")[0];
      assert.ok(editor2);
      await act(async () => {
        rProps(editor2).onChange({ target: { value: "hello world" } });
        await flush();
      });
      const saveBtn = doc.body.findAll((el) => el.tagName === "BUTTON" && el.textContent.trim() === "保存")[0];
      assert.ok(saveBtn);
      await act(async () => {
        rProps(saveBtn).onClick();
        await flush();
      });
      assert.deepEqual(writeCalls, [{
        workspaceId: "ws-empty",
        relativePath: ".env.local",
        content: "hello world",
        expectedEtag: "etag:.env.local:1",
      }]);
    } finally {
      await act(async () => { root.unmount(); });
      motion.set(prevMotion);
      restore();
    }
  });

  it("V18-11 & V18-57: expands canonical created.relativePath ancestor dirs on case-mismatched input and localizes LibraryApp strings in English", async () => {
    const model = await loadModelModule();
    assert.deepEqual(model.ancestorDirsForPath("Docs/Sub/notes.md"), ["Docs", "Docs/Sub"]);
    assert.deepEqual(model.ancestorDirsForPath("README.md"), []);
    const createdState = model.buildCreatedFileReadState({
      relativePath: "Docs/notes.md",
      name: "notes.md",
      size: 0,
      mtime: "2026-12-25T00:00:00Z",
      etag: "etag-1",
    });
    assert.deepEqual(model.ancestorDirsForPath(createdState.relativePath), ["Docs"]);

    const resolveDir = fileURLToPath(new URL("../src", import.meta.url));
    const built = await esbuild({
      stdin: {
        contents: `export { t } from "./i18n.ts";`,
        resolveDir,
        loader: "ts",
      },
      bundle: true,
      format: "esm",
      platform: "node",
      target: "es2022",
      write: false,
      plugins: [
        {
          name: "external-weaver",
          setup(b) {
            b.onResolve({ filter: /^@hikoo-core\/ai-weaver-ui(?:\/.*)?$/ }, ({ path }) => ({
              path: import.meta.resolve(path),
              external: true,
            }));
          },
        },
      ],
    });
    const { t } = await import("data:text/javascript;base64," + Buffer.from(built.outputFiles[0].contents).toString("base64"));
    const { i18n } = await import("@hikoo-core/ai-weaver-ui");
    const prev = i18n.get();
    try {
      i18n.set("en");
      const samples = [
        t("library.toast.registryIssues", "有 {count} 个工作区登记文件读取异常", { count: 2 }),
        t("library.toast.exportedFiles", "已安全导出 {count} 个文件。", { count: 3 }),
        t("library.unregister.removedStale", "已移除失效登记"),
        t("library.unregister.removed", "已取消工作区登记"),
        t("library.unregister.removedText", "{label}「{name}」（未删除本机磁盘目录）。", { label: "Workspace unregistered", name: "demo" }),
        t("library.unregister.failedTitle", "无法移除工作区登记"),
        t("library.git.worktreeCreatedStatus", "已创建成员 worktree。"),
        t("library.git.branchCreatedStatus", "已创建 Git 分支。"),
        t("library.git.worktreeReadySummary", "{memberId} / {repoId}（分支 {branch}）已就绪", { memberId: "dev", repoId: "app", branch: "feat/a" }),
        t("library.git.worktreeReadyJoin", "{summary}。{detail}", { summary: "dev / app (branch feat/a) is ready", detail: "Synced" }),
        t("library.git.worktreeCreatedTitle", "已创建 worktree"),
        t("library.git.launchNow", "立即启动…"),
      ];
      for (const sample of samples) {
        assert.doesNotMatch(sample, /[\u4e00-\u9fff「」（）。]/, `English string leaked CJK: ${sample}`);
      }
      const libAppSrc = readFileSync(new URL("../src/LibraryApp.tsx", import.meta.url), "utf8");
      for (const leaked of [
        "`有 ${result.issues.length} 个工作区登记文件读取异常`",
        "`已安全导出 ${count} 个文件。`",
        "title: \"无法移除工作区登记\"",
        "wasWorktree ? \"已创建成员 worktree。\"",
        "title: notice?.title ?? \"已创建 worktree\"",
        "label: \"立即启动…\"",
      ]) {
        assert.equal(libAppSrc.includes(leaked), false, `LibraryApp.tsx still contains raw hardcoded Chinese: ${leaked}`);
      }
    } finally {
      i18n.set(prev);
    }
  });

  it("W8-16 R-1/R-2: de-rolls auto-rolled-up parent on collapse+add+refresh while preserving explicit directory selection", async () => {
    const mod = await loadModelModule();
    const pkg = { relativePath: "pkg", name: "pkg", kind: "dir", size: 0 };
    const empty = { relativePath: "pkg/empty", name: "empty", kind: "file", size: 0 };
    const keep = { relativePath: "pkg/keep.txt", name: "keep.txt", kind: "file", size: 12 };
    const initialCtx = {
      dirEntries: { "": [pkg], pkg: [empty] },
      dirMeta: { "": { hiddenCount: 0, truncated: false }, pkg: { hiddenCount: 0, truncated: false } },
      showHidden: false,
      onlyChanged: false,
    };

    // R-1 core positive: check sole child pkg/empty -> rolls up to pkg -> collapse -> pkg/keep.txt added -> refresh -> de-rolls to ["pkg/empty"]
    const rolled = mod.toggleBatchSelection(mod.EMPTY_BATCH_SELECTION, "pkg/empty", true, initialCtx);
    assert.deepEqual(rolled.paths, ["pkg"]);
    const collapsedExpanded = mod.removeDirectorySubtreeCache({ pkg: true, "pkg/sub": true, open: true }, ["pkg"]);
    assert.deepEqual(collapsedExpanded, { open: true });
    const prunedAfterRefresh = mod.pruneDirectoryCacheForRefresh(
      { "": [pkg], pkg: [empty], open: [empty] },
      collapsedExpanded,
      "collapsed-subdirs",
    );
    assert.deepEqual(Object.keys(prunedAfterRefresh).sort(), ["", "open"]);
    const afterEvict = mod.expandEvictedRolledUpParents(rolled, prunedAfterRefresh);
    const afterRefresh = mod.reconcileBatchSelection(afterEvict, {
      dirEntries: { "": [pkg] },
      dirMeta: { "": { hiddenCount: 0, truncated: false } },
      showHidden: false,
      onlyChanged: false,
    });
    assert.deepEqual(afterRefresh.paths, ["pkg/empty"]);
    // Reconciling an expanded pkg that gained pkg/keep.txt also keeps only ["pkg/empty"]
    const expandedAfterNewFile = mod.reconcileBatchSelection(rolled, {
      dirEntries: { "": [pkg], pkg: [empty, keep] },
      dirMeta: { "": { hiddenCount: 0, truncated: false }, pkg: { hiddenCount: 0, truncated: false } },
      showHidden: false,
      onlyChanged: false,
    });
    assert.deepEqual(expandedAfterNewFile.paths, ["pkg/empty"]);

    // Boundary: explicit whole-directory selection stays ["pkg"] across collapse + new file + refresh
    const explicit = mod.toggleBatchSelection(mod.EMPTY_BATCH_SELECTION, "pkg", true, initialCtx);
    assert.deepEqual(
      mod.reconcileBatchSelection(mod.expandEvictedRolledUpParents(explicit, { "": [pkg] }), {
        dirEntries: { "": [pkg] },
        dirMeta: { "": { hiddenCount: 0, truncated: false } },
        showHidden: false,
        onlyChanged: false,
      }).paths,
      ["pkg"],
    );
  });
});
