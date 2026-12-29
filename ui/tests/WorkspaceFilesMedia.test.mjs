import { getReactProps, installFakeDom } from "@hikoo-core/ai-weaver-ui/testing/dom";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build as esbuild } from "esbuild";

const weaverRequire = createRequire(import.meta.resolve("@hikoo-core/ai-weaver-ui/react"));
const resolveFromWeaver = (specifier) => pathToFileURL(weaverRequire.resolve(specifier)).href;

async function loadPaneAndTypes() {
  const resolveDir = fileURLToPath(new URL("../src", import.meta.url));
  const built = await esbuild({
    stdin: {
      contents: `
        export { WorkspaceFilesPane } from "./components/WorkspaceFilesPane.tsx";
        export { errorText } from "./library-types.ts";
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

describe("WorkspaceFilesPane local media preview & safe default-app open", () => {
  it("renders media, preserves AP-1148/AP-1159 codes, enforces L0 unsafe hide, symlink parent reveal, strict fallback, and remote zero-reveal", async () => {
    const [
      { act, createElement },
      { createRoot },
      { DEFAULT_UI_PREFERENCES },
      { i18n },
      { PaperToastProvider, UiBridgeProvider },
      { WorkspaceFilesPane, errorText },
    ] = await Promise.all([
      import(resolveFromWeaver("react")),
      import(resolveFromWeaver("react-dom/client")),
      import("@hikoo-core/ai-law-contracts"),
      import("@hikoo-core/ai-weaver-ui"),
      import("@hikoo-core/ai-weaver-ui/react"),
      loadPaneAndTypes(),
    ]);

    const prevLocale = i18n.get();
    i18n.set("zh-CN");

    // J10: falls through to formatVortexError so AP-1159 / AP-1148 error codes are preserved
    assert.match(errorText({ code: "FORBIDDEN", details: { code: "UNSAFE_OPEN_BLOCKED" } }), /安全保护.*AP-1159/);
    assert.match(errorText({ code: "NOT_SUPPORTED", details: { code: "OPEN_PATH_UNAVAILABLE" } }), /系统默认应用.*AP-1148/);

    const { doc, window: win, container, restore } = installFakeDom();
    win.location = { href: "http://localhost/", pathname: "/", search: "", hash: "" };

    const getProps = (el) => getReactProps(el) ?? {};
    const trigger = (el, prop) => {
      const fn = getProps(el)[prop];
      if (typeof fn === "function") fn({ target: el, currentTarget: el, preventDefault() {}, stopPropagation() {} });
    };
    const flush = async () => { for (let i = 0; i < 8; i += 1) await Promise.resolve(); };

    const root = createRoot(container);

    const detail = {
      id: "ws-media",
      name: "Media WS",
      rootPath: "/ws/media",
      rootMissing: false,
      workspace: { id: "ws-media", name: "Media WS" },
      repos: [],
      worktrees: [],
    };

    try {
      const calls = [];
      const prefs = { ...DEFAULT_UI_PREFERENCES, locale: "zh-CN" };
      const makeBridge = (remote = false, legacyStrict = false) => ({
        platform: remote ? "linux" : "darwin",
        nodeId: remote ? "hk_host_remote" : "local",
        invoke: async (method, params) => {
          calls.push({ method, params });
          if (method === "workspaces.files.list") {
            return {
              workspaceId: "ws-media",
              rootPath: "/ws/media",
              relativePath: "",
              hasDocsDir: false,
              hiddenCount: 0,
              entries: [
                { name: "clip.mp4", relativePath: "clip.mp4", kind: "file", size: 3_000_000, mtime: "2026-12-26T00:00:00Z" },
                { name: "bad.png", relativePath: "bad.png", kind: "file", size: 1024, mtime: "2026-12-26T00:00:00Z" },
                { name: "sym.mp4", relativePath: "nested/sym.mp4", kind: "symlink", size: 64, mtime: "2026-12-26T00:00:00Z" },
                { name: "root-sym.mp4", relativePath: "root-sym.mp4", kind: "symlink", size: 64, mtime: "2026-12-26T00:00:00Z" },
                { name: "sample-archive.zip", relativePath: "sample-archive.zip", kind: "file", size: 4096, mtime: "2026-12-26T00:00:00Z" },
                { name: "archive-sample.bin", relativePath: "archive-sample.bin", kind: "file", size: 4096, mtime: "2026-12-26T00:00:00Z" },
                { name: "README.md", relativePath: "README.md", kind: "file", size: 64, mtime: "2026-12-26T00:00:00Z" },
              ],
              repos: [],
            };
          }
          if (method === "workspaces.files.read") {
            if (legacyStrict && params && ("includeMedia" in params || "includeMediaStream" in params)) {
              const err = new Error('Unrecognized keys: "includeMedia", "includeMediaStream"');
              err.code = "INVALID_ARGUMENT";
              err.details = { issues: [{ code: "unrecognized_keys", message: err.message, path: [] }] };
              throw err;
            }
            const rel = params?.relativePath;
            if (rel === "README.md") {
              return {
                relativePath: rel,
                name: "README.md",
                kind: "text",
                size: 64,
                mtime: "2026-12-26T00:00:00Z",
                editable: true,
                isMarkdown: true,
                content: "Legacy Strict README OK",
              };
            }
            if (rel === "clip.mp4") {
              return {
                relativePath: rel,
                name: "clip.mp4",
                kind: "video",
                size: 3_000_000,
                mtime: "2026-12-26T00:00:00Z",
                editable: false,
                mediaMimeType: "video/mp4",
                ...(remote ? {} : { mediaStreamUrl: "http://127.0.0.1:45123/media/ws-clip" }),
              };
            }
            if (rel === "bad.png") {
              return {
                relativePath: rel,
                name: "bad.png",
                kind: "image",
                size: 1024,
                mtime: "2026-12-26T00:00:00Z",
                editable: false,
                imageDataUrl: "data:image/png;base64,AAAA",
              };
            }
            if (rel === "nested/sym.mp4" || rel === "root-sym.mp4") {
              return {
                relativePath: rel,
                name: rel.split("/").pop(),
                kind: "binary",
                size: 64,
                mtime: "2026-12-26T00:00:00Z",
                editable: false,
                readonlyReason: "SYMLINK",
              };
            }
            return {
              relativePath: rel,
              name: rel,
              kind: "binary",
              size: 4096,
              mtime: "2026-12-26T00:00:00Z",
              editable: false,
              readonlyReason: "BINARY",
            };
          }
          return { opened: true, revealed: true };
        },
        onEvent: () => () => {},
        getPreferences: async () => prefs,
        setPreferences: async () => prefs,
        onPreferencesChange: () => () => {},
      });

      const renderWith = async (bridge, wsDetail = detail) => {
        await act(async () => {
          root.render(
            createElement(UiBridgeProvider, {
              bridge,
              scrollbars: "native",
              children: createElement(
                PaperToastProvider,
                null,
                createElement(WorkspaceFilesPane, {
                  active: true,
                  detail: wsDetail,
                  focusDocsSeq: 0,
                  refreshSignal: 0,
                  onGoRebindRoot: () => {},
                  onUnregister: () => {},
                  onWorkspaceChanged: () => {},
                }),
              ),
            }),
          );
          await flush();
        });
      };

      const selectRow = async (path) => {
        const row = container.findAll((el) => el.getAttribute("data-file-path") === path)[0];
        assert.ok(row, `Expected row for ${path}`);
        const btn = row.findAll((el) => el.tagName === "BUTTON" && el.className.includes("library-file-main"))[0];
        await act(async () => {
          trigger(btn, "onClick");
          await flush();
        });
      };

      const countRevealButtons = (scope = container) =>
        scope.findAll((el) => {
          if (el.tagName !== "BUTTON") return false;
          const hay = `${el.textContent} ${el.getAttribute("title") ?? ""} ${el.getAttribute("aria-label") ?? ""} ${el.getAttribute("data-local-media-action") ?? ""}`;
          return /访达|文件管理器|Finder|File Manager|\breveal\b/i.test(hay);
        }).length;

      // Local desktop mode
      await renderWith(makeBridge(false));

      // 1) Video playback + decode error fallback -> invokes workspaces.files.open & passes includeMedia/includeMediaStream
      await selectRow("clip.mp4");
      assert.ok(
        calls.some(
          (c) =>
            c.method === "workspaces.files.read" &&
            c.params?.relativePath === "clip.mp4" &&
            c.params?.includeMedia === true &&
            c.params?.includeMediaStream === true,
        ),
      );
      const videos = container.findAll((el) => el.tagName === "VIDEO");
      assert.equal(videos.length, 1);
      assert.equal(videos[0].src, "http://127.0.0.1:45123/media/ws-clip");

      await act(async () => {
        trigger(videos[0], "onError");
        await flush();
      });
      assert.equal(container.findAll((el) => el.tagName === "VIDEO").length, 0);
      const mediaOpenBtn = container.findAll(
        (el) => el.getAttribute("data-local-media-action") === "open-default",
      )[0];
      assert.ok(mediaOpenBtn);
      await act(async () => {
        trigger(mediaOpenBtn, "onClick");
        await flush();
      });
      assert.ok(
        calls.some((c) => c.method === "workspaces.files.open" && c.params?.relativePath === "clip.mp4"),
      );

      // 2) Broken image onError -> unmounts <img> and offers single non-duplicated reveal + open-default
      await selectRow("bad.png");
      const imgs = container.findAll((el) => el.tagName === "IMG");
      assert.equal(imgs.length, 1);
      await act(async () => {
        trigger(imgs[0], "onError");
        await flush();
      });
      assert.equal(container.findAll((el) => el.tagName === "IMG").length, 0);
      assert.match(container.textContent, /图片无法渲染/);
      assert.equal(
        container.findAll((el) => el.getAttribute("data-local-media-action") === "open-default").length,
        1,
      );
      const viewerCol = container.findAll((el) => el.hasAttribute("data-file-viewer"))[0];
      assert.equal(countRevealButtons(viewerCol), 1, "J20: Fallback viewer must not duplicate Finder button in header + card");

      // 3) J07: Symlink -> NEVER offers open-default; reveals parent folder ("nested" or root)
      await selectRow("nested/sym.mp4");
      assert.equal(
        container.findAll((el) => el.getAttribute("data-local-media-action") === "open-default").length,
        0,
      );
      const symRevealBtn = container.findAll((el) => el.getAttribute("data-local-media-action") === "reveal")[0];
      assert.match(symRevealBtn.textContent, /在访达中打开所在目录/);
      await act(async () => {
        trigger(symRevealBtn, "onClick");
        await flush();
      });
      assert.ok(
        calls.some((c) => c.method === "workspaces.files.reveal" && c.params?.relativePath === "nested"),
      );

      await selectRow("root-sym.mp4");
      const rootSymReveal = container.findAll((el) => el.getAttribute("data-local-media-action") === "reveal")[0];
      await act(async () => {
        trigger(rootSymReveal, "onClick");
        await flush();
      });
      const lastReveal = calls.filter((c) => c.method === "workspaces.files.reveal").at(-1);
      assert.deepEqual(lastReveal?.params, { workspaceId: "ws-media" });

      // 4) J15: .bin hides Open button while safe .zip shows Open button
      await selectRow("archive-sample.bin");
      assert.equal(
        container.findAll((el) => el.getAttribute("data-local-media-action") === "open-default").length,
        0,
      );
      assert.equal(countRevealButtons(viewerCol), 1);

      await selectRow("sample-archive.zip");
      const zipOpen = container.findAll((el) => el.getAttribute("data-local-media-action") === "open-default")[0];
      assert.ok(zipOpen);
      await act(async () => {
        trigger(zipOpen, "onClick");
        await flush();
      });
      assert.ok(
        calls.some((c) => c.method === "workspaces.files.open" && c.params?.relativePath === "sample-archive.zip"),
      );

      // 5) J03: legacy .strict() plugin on README.md retries ONCE with { workspaceId, relativePath }
      calls.length = 0;
      await renderWith(makeBridge(false, true), { ...detail, id: "ws-legacy" });
      await selectRow("README.md");
      const readCalls = calls.filter((c) => c.method === "workspaces.files.read");
      assert.equal(readCalls.length, 2);
      assert.deepEqual(readCalls[1]?.params, { workspaceId: "ws-legacy", relativePath: "README.md" });
      assert.match(container.textContent, /Legacy Strict README OK/);

      // 6) J04: Remote mode -> passes includeMediaStream: false, zero <video>, ZERO reveal buttons across ENTIRE pane
      calls.length = 0;
      await renderWith(makeBridge(true), { ...detail, id: "ws-remote" });
      assert.equal(countRevealButtons(container), 0, "J04: Remote toolbar + rows must have 0 reveal buttons");
      await selectRow("clip.mp4");
      assert.ok(
        calls.some(
          (c) =>
            c.method === "workspaces.files.read" &&
            c.params?.relativePath === "clip.mp4" &&
            c.params?.includeMedia === true &&
            c.params?.includeMediaStream === false,
        ),
      );
      assert.equal(container.findAll((el) => el.tagName === "VIDEO").length, 0);
      assert.equal(countRevealButtons(container), 0, "J04: Remote viewer must have 0 reveal buttons");
      assert.equal(calls.filter((c) => c.method === "workspaces.files.reveal").length, 0);
      assert.match(container.textContent, /远端或网页环境/);
    } finally {
      await act(async () => {
        root.unmount();
      });
      restore();
      i18n.set(prevLocale);
    }
  });
});
