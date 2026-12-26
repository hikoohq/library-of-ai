import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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
  it("imports @hikoo-core/ai-weaver-ui/styles/local-media.css explicitly in ui/src/styles.css", () => {
    const cssPath = fileURLToPath(new URL("../src/styles.css", import.meta.url));
    const css = readFileSync(cssPath, "utf8");
    assert.match(css, /@import\s+["']@hikoo-core\/ai-weaver-ui\/styles\/local-media\.css["'];/);
  });

  it("renders video/audio via LocalMediaPlayer, handles decode & image onError, guards symlink/protected paths, and degrades cleanly on remote", async () => {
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

    assert.match(errorText({ code: "FORBIDDEN", details: { code: "UNSAFE_OPEN_BLOCKED" } }), /安全保护/);
    assert.match(errorText({ code: "NOT_SUPPORTED", details: { code: "OPEN_PATH_UNAVAILABLE" } }), /系统默认应用/);

    class MiniNode {
      parentNode = null;
      childNodes = [];
      constructor(nodeType, nodeName, ownerDocument, text = "") {
        this.nodeType = nodeType;
        this.nodeName = nodeName;
        this.ownerDocument = ownerDocument;
        this._t = text;
      }
      get firstChild() { return this.childNodes[0] ?? null; }
      get lastChild() { return this.childNodes[this.childNodes.length - 1] ?? null; }
      get nextSibling() {
        if (!this.parentNode) return null;
        const i = this.parentNode.childNodes.indexOf(this);
        return i >= 0 ? (this.parentNode.childNodes[i + 1] ?? null) : null;
      }
      get nodeValue() { return this._t; }
      set nodeValue(v) { this._t = String(v ?? ""); }
      get textContent() {
        return this.nodeType === 3 || this.nodeType === 8 ? this._t : this.childNodes.map((c) => c.textContent).join("");
      }
      set textContent(v) {
        if (this.nodeType === 3 || this.nodeType === 8) { this._t = String(v ?? ""); return; }
        for (const c of this.childNodes) c.parentNode = null;
        this.childNodes = [];
        if (v) this.appendChild(new MiniNode(3, "#text", this.ownerDocument, String(v)));
      }
      appendChild(c) {
        if (c.parentNode) c.parentNode.removeChild(c);
        c.parentNode = this;
        this.childNodes.push(c);
        return c;
      }
      insertBefore(c, ref) {
        if (!ref) return this.appendChild(c);
        if (c.parentNode) c.parentNode.removeChild(c);
        const i = this.childNodes.indexOf(ref);
        c.parentNode = this;
        if (i < 0) this.childNodes.push(c);
        else this.childNodes.splice(i, 0, c);
        return c;
      }
      removeChild(c) {
        const i = this.childNodes.indexOf(c);
        if (i >= 0) this.childNodes.splice(i, 1);
        c.parentNode = null;
        return c;
      }
      contains(other) {
        let cur = other;
        while (cur) { if (cur === this) return true; cur = cur.parentNode; }
        return false;
      }
    }

    class MiniEl extends MiniNode {
      constructor(tag, doc, ns = "http://www.w3.org/1999/xhtml") {
        super(1, tag.toUpperCase(), doc);
        this.tagName = tag.toUpperCase();
        this.namespaceURI = ns;
        this.attrs = new Map();
        this.dataset = {};
        this.style = { setProperty() {}, removeProperty() {}, getPropertyValue() { return ""; } };
        this.disabled = false;
        this.src = "";
        this.value = "";
      }
      get className() { return this.attrs.get("class") ?? ""; }
      set className(v) { this.attrs.set("class", String(v)); }
      get children() { return this.childNodes.filter((c) => c instanceof MiniEl); }
      setAttribute(k, v) {
        const s = String(v);
        this.attrs.set(k, s);
        if (k === "disabled") this.disabled = true;
        if (k === "src") this.src = s;
      }
      removeAttribute(k) {
        this.attrs.delete(k);
        if (k === "disabled") this.disabled = false;
        if (k === "src") this.src = "";
      }
      getAttribute(k) { return this.attrs.get(k) ?? null; }
      hasAttribute(k) { return this.attrs.has(k); }
      addEventListener() {}
      removeEventListener() {}
      focus() {}
      blur() {}
      querySelector() { return null; }
      querySelectorAll() { return []; }
      findAll(pred) {
        const out = [];
        const walk = (n) => {
          for (const c of n.childNodes) {
            if (c instanceof MiniEl) {
              if (pred(c)) out.push(c);
              walk(c);
            }
          }
        };
        walk(this);
        return out;
      }
    }

    class MiniDoc extends MiniNode {
      constructor() {
        super(9, "#document", null);
        this.documentElement = new MiniEl("html", this);
        this.body = new MiniEl("body", this);
        this.documentElement.appendChild(this.body);
        this.appendChild(this.documentElement);
        this.activeElement = this.body;
        this.defaultView = null;
      }
      createElement(t) { return new MiniEl(t, this); }
      createElementNS(ns, t) { return new MiniEl(t, this, ns); }
      createTextNode(t) { return new MiniNode(3, "#text", this, String(t)); }
      createComment(t) { return new MiniNode(8, "#comment", this, String(t)); }
      addEventListener() {}
      removeEventListener() {}
      querySelectorAll() { return []; }
    }

    const g = globalThis;
    const keys = [
      "window", "document", "Node", "Element", "HTMLElement",
      "HTMLIFrameElement", "SVGElement", "IS_REACT_ACT_ENVIRONMENT",
    ];
    const saved = new Map();
    for (const k of keys) if (k in g) saved.set(k, g[k]);

    class FakeIFrame extends MiniEl {}
    const doc = new MiniDoc();
    const win = {
      document: doc,
      Node: MiniNode,
      Element: MiniEl,
      HTMLElement: MiniEl,
      HTMLIFrameElement: FakeIFrame,
      SVGElement: MiniEl,
      addEventListener() {},
      removeEventListener() {},
      setTimeout,
      clearTimeout,
      requestAnimationFrame: (cb) => setTimeout(cb, 0),
      cancelAnimationFrame: (id) => clearTimeout(id),
      innerWidth: 1280,
      innerHeight: 800,
      location: { href: "http://localhost/", pathname: "/", search: "", hash: "" },
    };
    doc.defaultView = win;
    g.window = win;
    g.document = doc;
    g.Node = MiniNode;
    g.Element = MiniEl;
    g.HTMLElement = MiniEl;
    g.HTMLIFrameElement = FakeIFrame;
    g.SVGElement = MiniEl;
    g.IS_REACT_ACT_ENVIRONMENT = true;

    const getProps = (el) => {
      const k = Object.keys(el).find((name) => name.startsWith("__reactProps$"));
      return k ? el[k] ?? {} : {};
    };
    const trigger = (el, prop) => {
      const fn = getProps(el)[prop];
      if (typeof fn === "function") fn({ target: el, currentTarget: el, preventDefault() {}, stopPropagation() {} });
    };
    const flush = async () => { for (let i = 0; i < 8; i += 1) await Promise.resolve(); };

    const container = doc.createElement("div");
    doc.body.appendChild(container);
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
      const makeBridge = (remote = false) => ({
        platform: remote ? "linux" : "darwin",
        nodeId: remote ? "hk_host_remote" : "local",
        getShellCapabilities: async () => ({
          container: remote ? "web" : "electron",
          runtimeLocation: remote ? "remote" : "local",
          nativeFileDialog: !remote,
          nativeDirectoryTarget: !remote,
          nativeWindowControls: !remote,
          nativePreviewView: !remote,
          powerSaveBlocker: !remote,
        }),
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
                { name: "sym.mp4", relativePath: "sym.mp4", kind: "symlink", size: 64, mtime: "2026-12-26T00:00:00Z" },
                { name: "raw.bin", relativePath: "raw.bin", kind: "file", size: 4096, mtime: "2026-12-26T00:00:00Z" },
              ],
              repos: [],
            };
          }
          if (method === "workspaces.files.read") {
            const rel = params?.relativePath;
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
            if (rel === "sym.mp4") {
              return {
                relativePath: rel,
                name: "sym.mp4",
                kind: "binary",
                size: 64,
                mtime: "2026-12-26T00:00:00Z",
                editable: false,
                readonlyReason: "SYMLINK",
              };
            }
            return {
              relativePath: rel,
              name: "raw.bin",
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

      const renderWith = async (bridge) => {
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
                  detail,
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
        "Expected local workspaces.files.read to pass includeMedia: true & includeMediaStream: true",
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

      // 2) Broken image onError -> unmounts <img> and offers open-default + reveal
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
        container.findAll((el) => el.getAttribute("data-workspace-file-action") === "open-default").length,
        1,
      );

      // 3) Symlink -> NEVER offers open-default, only reveal
      await selectRow("sym.mp4");
      assert.equal(
        container.findAll((el) => el.getAttribute("data-workspace-file-action") === "open-default").length,
        0,
      );
      assert.equal(
        container.findAll((el) => el.getAttribute("data-workspace-file-action") === "reveal").length,
        1,
      );

      // 4) Remote mode -> passes includeMediaStream: false, zero <video>, zero dead open/reveal buttons
      calls.length = 0;
      await renderWith(makeBridge(true));
      await selectRow("clip.mp4");
      assert.ok(
        calls.some(
          (c) =>
            c.method === "workspaces.files.read" &&
            c.params?.relativePath === "clip.mp4" &&
            c.params?.includeMedia === true &&
            c.params?.includeMediaStream === false,
        ),
        "Expected remote workspaces.files.read to pass includeMedia: true & includeMediaStream: false",
      );
      assert.equal(container.findAll((el) => el.tagName === "VIDEO").length, 0);
      assert.equal(
        container.findAll(
          (el) =>
            el.getAttribute("data-local-media-action") === "open-default" ||
            el.getAttribute("data-local-media-action") === "reveal",
        ).length,
        0,
      );
      assert.match(container.textContent, /远端或网页环境/);
    } finally {
      await act(async () => {
        root.unmount();
      });
      for (const k of keys) {
        if (saved.has(k)) g[k] = saved.get(k);
        else delete g[k];
      }
      i18n.set(prevLocale);
    }
  });
});
