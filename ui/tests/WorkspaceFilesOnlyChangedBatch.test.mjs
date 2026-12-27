import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build as esbuild } from "esbuild";

const weaverRequire = createRequire(import.meta.resolve("@hikoo-core/ai-weaver-ui/react"));
const resolveFromWeaver = (specifier) => pathToFileURL(weaverRequire.resolve(specifier)).href;

async function loadWorkspaceFilesPaneModule() {
  const resolveDir = fileURLToPath(new URL("../src", import.meta.url));
  const built = await esbuild({
    stdin: {
      contents: `export { WorkspaceFilesPane } from "./components/WorkspaceFilesPane.tsx";`,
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

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeEntry(relativePath, kind = "file", extra = {}) {
  return {
    name: relativePath.split("/").pop() ?? relativePath,
    relativePath,
    kind,
    size: kind === "dir" ? 0 : 128,
    mtime: "2026-12-27T00:00:00.000Z",
    ...extra,
  };
}

function createMiniDomEnv() {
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
    get previousSibling() {
      if (!this.parentNode) return null;
      const i = this.parentNode.childNodes.indexOf(this);
      return i > 0 ? this.parentNode.childNodes[i - 1] : null;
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
      this.style = { setProperty() {}, removeProperty() { return ""; } };
      this.disabled = false;
      this.checked = false;
      this.indeterminate = false;
      this.value = "";
    }
    get className() { return this.attrs.get("class") ?? ""; }
    set className(v) { this.attrs.set("class", String(v)); }
    get classList() {
      const self = this;
      const tokens = () => self.className.split(/\s+/).filter(Boolean);
      return {
        contains: (c) => tokens().includes(c),
        add: (...cs) => { self.className = [...new Set([...tokens(), ...cs])].join(" "); },
        remove: (...cs) => { self.className = tokens().filter((t) => !cs.includes(t)).join(" "); },
        toggle: (c, force) => {
          const has = tokens().includes(c);
          const next = force !== undefined ? Boolean(force) : !has;
          if (next && !has) self.className = [...tokens(), c].join(" ");
          else if (!next && has) self.className = tokens().filter((t) => t !== c).join(" ");
          return next;
        },
      };
    }
    get children() { return this.childNodes.filter((c) => c instanceof MiniEl); }
    get parentElement() { return this.parentNode instanceof MiniEl ? this.parentNode : null; }
    setAttribute(k, v) {
      this.attrs.set(k, String(v));
      if (k === "disabled") this.disabled = true;
    }
    removeAttribute(k) {
      this.attrs.delete(k);
      if (k === "disabled") this.disabled = false;
    }
    getAttribute(k) { return this.attrs.get(k) ?? null; }
    hasAttribute(k) { return this.attrs.has(k); }
    addEventListener() {}
    removeEventListener() {}
    focus() { if (this.ownerDocument) this.ownerDocument.activeElement = this; }
    blur() {}
    closest() { return null; }
    querySelector() { return null; }
    querySelectorAll() { return []; }
    getBoundingClientRect() { return { left: 0, top: 0, right: 200, bottom: 40, width: 200, height: 40 }; }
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
  class MiniIFrame extends MiniEl {}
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
    createElement(tag) { return new MiniEl(tag, this); }
    createElementNS(ns, tag) { return new MiniEl(tag, this, ns); }
    createTextNode(t) { return new MiniNode(3, "#text", this, String(t)); }
    createComment(t) { return new MiniNode(8, "#comment", this, String(t)); }
    addEventListener() {}
    removeEventListener() {}
    querySelector() { return null; }
    querySelectorAll() { return []; }
  }

  const g = globalThis;
  const keys = [
    "window", "document", "Node", "Element", "HTMLElement", "HTMLIFrameElement", "SVGElement",
    "requestAnimationFrame", "cancelAnimationFrame", "IS_REACT_ACT_ENVIRONMENT",
  ];
  const saved = new Map();
  for (const k of keys) if (k in g) saved.set(k, g[k]);

  const doc = new MiniDoc();
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  const raf = (cb) => setTimeout(() => cb(Date.now()), 0);
  const win = {
    document: doc,
    Node: MiniNode,
    Element: MiniEl,
    HTMLElement: MiniEl,
    HTMLIFrameElement: MiniIFrame,
    SVGElement: MiniEl,
    requestAnimationFrame: raf,
    cancelAnimationFrame: clearTimeout,
    addEventListener() {},
    removeEventListener() {},
    matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
  };
  doc.defaultView = win;
  Object.assign(g, {
    window: win, document: doc, Node: MiniNode, Element: MiniEl, HTMLElement: MiniEl,
    HTMLIFrameElement: MiniIFrame, SVGElement: MiniEl, requestAnimationFrame: raf,
    cancelAnimationFrame: clearTimeout, IS_REACT_ACT_ENVIRONMENT: true,
  });

  return {
    doc,
    container,
    rProps(el) {
      const k = Object.keys(el).find((key) => key.startsWith("__reactProps$"));
      return k ? el[k] : undefined;
    },
    async flush(n = 8) {
      for (let i = 0; i < n; i += 1) await Promise.resolve();
    },
    restore() {
      for (const k of keys) {
        if (saved.has(k)) g[k] = saved.get(k);
        else delete g[k];
      }
    },
  };
}

describe("WorkspaceFilesPane onlyChanged filter invalidation & batch trash safety (W9-08)", () => {
  it("invalidates stale list & selection immediately on onlyChanged toggle, disables select-all/submit until ready, and submits only valid selectable items", async () => {
    const [{ act, createElement }, { createRoot }, { DEFAULT_UI_PREFERENCES }, { motion }, { PaperToastProvider, UiBridgeProvider }, { WorkspaceFilesPane }] =
      await Promise.all([
        import(resolveFromWeaver("react")),
        import(resolveFromWeaver("react-dom/client")),
        import("@hikoo-core/ai-law-contracts"),
        import("@hikoo-core/ai-weaver-ui"),
        import("@hikoo-core/ai-weaver-ui/react"),
        loadWorkspaceFilesPaneModule(),
      ]);

    const env = createMiniDomEnv();
    const { doc, container, rProps, flush } = env;

    const rootEntriesInitial = [
      makeEntry("empty", "dir"),
      makeEntry("folder", "dir"),
      makeEntry(".hikoo", "dir", { protected: true, hidden: true }),
    ];
    const changedEntries = [
      makeEntry("folder/note.md", "file", { gitStatus: "M" }),
      makeEntry("folder/deleted.ts", "file", { gitStatus: "D" }),
      makeEntry(".hikoo/meta.json", "file", { protected: true }),
    ];

    let changedDeferred = createDeferred();
    let normalDeferred = null;
    const trashCalls = [];

    const bridge = {
      platform: "darwin",
      nodeId: "local",
      invoke: async (method, params) => {
        if (method === "workspaces.files.list") {
          if (params.onlyChanged) {
            return changedDeferred.promise;
          }
          if (normalDeferred) {
            return normalDeferred.promise;
          }
          return {
            workspaceId: params.workspaceId,
            relativePath: params.relativePath ?? "",
            entries: rootEntriesInitial,
            hiddenCount: 0,
            truncated: false,
            repos: [],
            hasDocsDir: false,
          };
        }
        if (method === "workspaces.files.trash") {
          trashCalls.push(params);
          return { trashed: params.paths, skipped: [], freedBytes: 128, prunedRepoIds: [] };
        }
        return {};
      },
      onEvent: () => () => {},
      getPreferences: async () => ({ ...DEFAULT_UI_PREFERENCES, motion: "reduced" }),
      setPreferences: async (p) => ({ ...DEFAULT_UI_PREFERENCES, motion: "reduced", ...p }),
      onPreferencesChange: () => () => {},
    };

    const detail = {
      id: "ws-w9-08",
      name: "W9-08 WS",
      rootPath: "/tmp/ws-w9-08",
      rootMissing: false,
      repos: [],
      workspace: { id: "ws-w9-08", name: "W9-08 WS", rootPath: "/tmp/ws-w9-08" },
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

      // Enter batch mode and select a root folder before toggling onlyChanged.
      const batchBtn = doc.body.findAll((el) => el.tagName === "BUTTON" && el.hasAttribute("data-batch-toggle"))[0];
      assert.ok(batchBtn, "batch toggle button should exist");
      await act(async () => {
        rProps(batchBtn).onClick();
        await flush();
      });

      const emptyCheckbox = doc.body.findAll((el) => el.tagName === "INPUT" && el.getAttribute("aria-label") === "empty")[0];
      assert.ok(emptyCheckbox);
      await act(async () => {
        rProps(emptyCheckbox).onChange({ target: { checked: true } });
        await flush();
      });
      assert.match(doc.body.textContent, /已选 1 项/);

      // Toggle "仅看改动" while scan is still pending.
      const onlyChangedBtn = doc.body.findAll((el) => el.tagName === "BUTTON" && el.textContent.trim() === "仅看改动")[0];
      assert.ok(onlyChangedBtn);
      await act(async () => {
        rProps(onlyChangedBtn).onClick();
        await flush();
      });

      // Stale root list and stale selection must be invalidated immediately.
      const rowsDuringScan = doc.body.findAll((el) => el.hasAttribute("data-file-path")).map((el) => el.getAttribute("data-file-path"));
      assert.deepEqual(rowsDuringScan, [], "stale root rows must be cleared while onlyChanged scan is pending");
      assert.doesNotMatch(doc.body.textContent, /已选 1 项/, "stale selection must be cleared immediately");

      const batchBar = doc.body.findAll((el) => el.hasAttribute("data-batch-bar"))[0];
      assert.ok(batchBar, "batch bar remains mounted");
      const selectAllDuringScan = batchBar.findAll((el) => el.tagName === "BUTTON" && el.textContent.trim() === "全选")[0];
      assert.ok(selectAllDuringScan, "select-all button should be rendered in disabled state while scanning");
      assert.equal(selectAllDuringScan.disabled, true, "select-all must be disabled before scan results are ready");

      const submitDuringScan = batchBar.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("移入废纸篓"))[0];
      assert.ok(submitDuringScan);
      assert.equal(submitDuringScan.disabled, true, "batch submit must be disabled before scan results are ready");

      // Even invoking handlers programmatically while scanning must do nothing.
      await act(async () => {
        rProps(selectAllDuringScan).onClick?.();
        rProps(submitDuringScan).onClick?.();
        await flush();
      });
      assert.equal(trashCalls.length, 0);

      // Resolve onlyChanged scan with changed file + Git D + protected item.
      await act(async () => {
        changedDeferred.resolve({
          workspaceId: "ws-w9-08",
          relativePath: "",
          entries: changedEntries,
          hiddenCount: 0,
          truncated: false,
          repos: [],
          hasDocsDir: false,
        });
        await flush();
      });

      // Protected & Git D entries must remain non-selectable.
      const deletedBox = doc.body.findAll((el) => el.tagName === "INPUT" && el.getAttribute("aria-label") === "folder/deleted.ts")[0];
      const protectedBox = doc.body.findAll((el) => el.tagName === "INPUT" && el.getAttribute("aria-label") === ".hikoo/meta.json")[0];
      assert.equal(deletedBox?.disabled, true, "Git D entry must be disabled");
      assert.equal(protectedBox?.disabled, true, "protected entry must be disabled");

      // Select-all now selects ONLY folder/note.md.
      const selectAllReady = batchBar.findAll((el) => el.tagName === "BUTTON" && el.textContent.trim() === "全选")[0];
      assert.ok(selectAllReady);
      assert.equal(selectAllReady.disabled, false);
      await act(async () => {
        rProps(selectAllReady).onClick();
        await flush();
      });
      assert.match(doc.body.textContent, /已选 1 项/);

      // Open confirm dialog and verify confirm list matches submitted paths 1:1.
      const submitReady = batchBar.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("移入废纸篓 (1)"))[0];
      assert.ok(submitReady);
      await act(async () => {
        rProps(submitReady).onClick();
        await flush();
      });
      const confirmListItems = doc.body
        .findAll((el) => el.tagName === "UL" && el.className.includes("library-confirm-path-list"))
        .flatMap((ul) => ul.findAll((li) => li.tagName === "LI").map((li) => li.textContent.trim()));
      assert.deepEqual(confirmListItems, ["folder/note.md"]);

      const confirmBtn = doc.body.findAll((el) => el.tagName === "BUTTON" && el.textContent.trim() === "移入废纸篓").at(-1);
      assert.ok(confirmBtn);
      await act(async () => {
        rProps(confirmBtn).onClick();
        await flush();
      });
      assert.deepEqual(trashCalls, [{ workspaceId: "ws-w9-08", paths: ["folder/note.md"] }]);

      // Toggle back to normal directory mode: normal folder batch selection keeps original behavior.
      normalDeferred = createDeferred();
      const onlyChangedBtn2 = doc.body.findAll((el) => el.tagName === "BUTTON" && el.textContent.trim() === "仅看改动")[0];
      await act(async () => {
        rProps(onlyChangedBtn2).onClick();
        await flush();
      });
      assert.deepEqual(
        doc.body.findAll((el) => el.hasAttribute("data-file-path")).map((el) => el.getAttribute("data-file-path")),
        [],
        "leaving onlyChanged must also invalidate stale changed rows until normal list loads",
      );
      await act(async () => {
        normalDeferred.resolve({
          workspaceId: "ws-w9-08",
          relativePath: "",
          entries: rootEntriesInitial,
          hiddenCount: 0,
          truncated: false,
          repos: [],
          hasDocsDir: false,
        });
        normalDeferred = null;
        await flush();
      });

      const reenterBatchBtn = doc.body.findAll((el) => el.tagName === "BUTTON" && el.hasAttribute("data-batch-toggle"))[0];
      if (!reenterBatchBtn.textContent.includes("退出批量")) {
        await act(async () => {
          rProps(reenterBatchBtn).onClick();
          await flush();
        });
      }
      const folderBox = doc.body.findAll((el) => el.tagName === "INPUT" && el.getAttribute("aria-label") === "folder")[0];
      assert.ok(folderBox);
      await act(async () => {
        rProps(folderBox).onChange({ target: { checked: true } });
        await flush();
      });
      const submitFolderBtn = doc.body.findAll((el) => el.hasAttribute("data-batch-bar"))[0]
        .findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("移入废纸篓 (1)"))[0];
      await act(async () => {
        rProps(submitFolderBtn).onClick();
        await flush();
      });
      const folderConfirmItems = doc.body
        .findAll((el) => el.tagName === "UL" && el.className.includes("library-confirm-path-list"))
        .flatMap((ul) => ul.findAll((li) => li.tagName === "LI").map((li) => li.textContent.trim()));
      assert.deepEqual(folderConfirmItems, ["folder/"]);
      const confirmFolderBtn = doc.body.findAll((el) => el.tagName === "BUTTON" && el.textContent.trim() === "移入废纸篓").at(-1);
      await act(async () => {
        rProps(confirmFolderBtn).onClick();
        await flush();
      });
      assert.deepEqual(trashCalls[1], { workspaceId: "ws-w9-08", paths: ["folder"] });
    } finally {
      await act(async () => { root.unmount(); });
      motion.set(prevMotion);
      env.restore();
    }
  });

  it("keeps Git dirty second-confirmation paths synced with current filter results and drops invalidated entries before resubmit", async () => {
    const [{ act, createElement }, { createRoot }, { DEFAULT_UI_PREFERENCES }, { motion }, { PaperToastProvider, UiBridgeProvider }, { WorkspaceFilesPane }] =
      await Promise.all([
        import(resolveFromWeaver("react")),
        import(resolveFromWeaver("react-dom/client")),
        import("@hikoo-core/ai-law-contracts"),
        import("@hikoo-core/ai-weaver-ui"),
        import("@hikoo-core/ai-weaver-ui/react"),
        loadWorkspaceFilesPaneModule(),
      ]);

    const env = createMiniDomEnv();
    const { doc, container, rProps, flush } = env;

    let currentChanged = [
      makeEntry("repo/a.ts", "file", { gitStatus: "M" }),
      makeEntry("repo/b.ts", "file", { gitStatus: "M" }),
    ];
    const trashCalls = [];
    let requireDirtyOnce = true;

    const bridge = {
      platform: "darwin",
      nodeId: "local",
      invoke: async (method, params) => {
        if (method === "workspaces.files.list") {
          return {
            workspaceId: params.workspaceId,
            relativePath: params.relativePath ?? "",
            entries: params.onlyChanged ? currentChanged : [makeEntry("repo", "dir", { isGitRepo: true })],
            hiddenCount: 0,
            truncated: false,
            repos: [],
            hasDocsDir: false,
          };
        }
        if (method === "workspaces.files.trash") {
          trashCalls.push(params);
          if (requireDirtyOnce && !params.confirmDirtyGit) {
            requireDirtyOnce = false;
            const err = new Error("dirty git");
            err.code = "FAILED_PRECONDITION";
            err.details = {
              code: "GIT_DIRTY_CONFIRM_REQUIRED",
              confirmToken: "tok-ab",
              dirtyRepos: [
                {
                  relativePath: "repo",
                  branch: "main",
                  dirtyCount: 2,
                  unpushedCount: 0,
                  hasStash: false,
                  hasUpstream: true,
                  sampleFiles: ["a.ts", "b.ts"],
                },
              ],
            };
            throw err;
          }
          return { trashed: params.paths, skipped: [], freedBytes: 64, prunedRepoIds: [] };
        }
        return {};
      },
      onEvent: () => () => {},
      getPreferences: async () => ({ ...DEFAULT_UI_PREFERENCES, motion: "reduced" }),
      setPreferences: async (p) => ({ ...DEFAULT_UI_PREFERENCES, motion: "reduced", ...p }),
      onPreferencesChange: () => () => {},
    };

    const detail = {
      id: "ws-w9-08-git",
      name: "W9-08 Git WS",
      rootPath: "/tmp/ws-w9-08-git",
      rootMissing: false,
      repos: [],
      workspace: { id: "ws-w9-08-git", name: "W9-08 Git WS", rootPath: "/tmp/ws-w9-08-git" },
    };

    const renderPane = (refreshSignal) =>
      createElement(UiBridgeProvider, {
        bridge,
        scrollbars: "native",
        children: createElement(PaperToastProvider, {
          children: createElement(WorkspaceFilesPane, {
            active: true,
            detail,
            focusDocsSeq: 0,
            refreshSignal,
            onGoRebindRoot: () => {},
            onUnregister: () => {},
            onWorkspaceChanged: () => {},
          }),
        }),
      });

    const prevMotion = motion.get();
    motion.set("reduced");
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(renderPane(0));
        await flush();
      });

      // Switch to onlyChanged, enter batch mode, select all 2 changed files.
      await act(async () => {
        rProps(doc.body.findAll((el) => el.tagName === "BUTTON" && el.textContent.trim() === "仅看改动")[0]).onClick();
        await flush();
      });
      await act(async () => {
        rProps(doc.body.findAll((el) => el.tagName === "BUTTON" && el.hasAttribute("data-batch-toggle"))[0]).onClick();
        await flush();
      });
      await act(async () => {
        rProps(doc.body.findAll((el) => el.hasAttribute("data-batch-bar"))[0]
          .findAll((el) => el.tagName === "BUTTON" && el.textContent.trim() === "全选")[0]).onClick();
        await flush();
      });
      await act(async () => {
        rProps(doc.body.findAll((el) => el.hasAttribute("data-batch-bar"))[0]
          .findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("移入废纸篓 (2)"))[0]).onClick();
        await flush();
      });

      // First confirmation triggers GIT_DIRTY_CONFIRM_REQUIRED -> opens second confirm dialog.
      await act(async () => {
        rProps(doc.body.findAll((el) => el.tagName === "BUTTON" && el.textContent.trim() === "移入废纸篓").at(-1)).onClick();
        await flush();
      });
      assert.match(doc.body.textContent, /检测到未提交或未推送的 Git 改动/);
      const dirtyConfirmList = doc.body
        .findAll((el) => el.tagName === "UL" && el.className.includes("library-confirm-path-list"))
        .flatMap((ul) => ul.findAll((li) => li.tagName === "LI").map((li) => li.textContent.trim()));
      assert.deepEqual(dirtyConfirmList, ["repo/a.ts", "repo/b.ts"]);

      // While Git dirty confirm is open, external refresh makes repo/b.ts become Git D (unselectable).
      currentChanged = [
        makeEntry("repo/a.ts", "file", { gitStatus: "M" }),
        makeEntry("repo/b.ts", "file", { gitStatus: "D" }),
      ];
      // Bypass selfMutateUntilRef window by waiting? No, refreshSignal only triggers when Date.now() >= selfMutateUntilRef.
      // Use the toolbar refresh button (or direct reload) — here click refresh button to simulate concurrent list refresh.
      const refreshBtn = doc.body.findAll((el) => el.tagName === "BUTTON" && el.textContent.trim() === "刷新")[0];
      await act(async () => {
        rProps(refreshBtn).onClick();
        await flush();
      });

      // The pending dialog must have dropped repo/b.ts and cleared the stale tok-ab dirtyConfirm so user confirms the accurate list ["repo/a.ts"].
      const updatedConfirmList = doc.body
        .findAll((el) => el.tagName === "UL" && el.className.includes("library-confirm-path-list"))
        .flatMap((ul) => ul.findAll((li) => li.tagName === "LI").map((li) => li.textContent.trim()));
      assert.deepEqual(updatedConfirmList, ["repo/a.ts"], "confirm list must drop newly unselectable Git D item");
      assert.doesNotMatch(doc.body.textContent, /确认移入废纸篓/, "stale dirtyConfirm token for old path set must be cleared");

      // Confirming now submits ONLY ["repo/a.ts"] without stale confirmToken.
      await act(async () => {
        rProps(doc.body.findAll((el) => el.tagName === "BUTTON" && el.textContent.trim() === "移入废纸篓").at(-1)).onClick();
        await flush();
      });
      assert.deepEqual(trashCalls[1], { workspaceId: "ws-w9-08-git", paths: ["repo/a.ts"] });
    } finally {
      await act(async () => { root.unmount(); });
      motion.set(prevMotion);
      env.restore();
    }
  });
});
