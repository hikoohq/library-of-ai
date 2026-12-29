import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { build as esbuild } from "esbuild";
import { DEFAULT_UI_PREFERENCES } from "@hikoo-core/ai-law-contracts";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const UI_SRC = join(TEST_DIR, "../src");

let cachedBundle;
function loadBundle() {
  if (cachedBundle) return cachedBundle;
  cachedBundle = (async () => {
    const plugin = {
      name: "library-patrol-test-externals",
      setup(b) {
        b.onResolve({ filter: /^(react|react\/jsx-runtime|react-dom|react-dom\/client|react-dom\/server)$/ }, (args) => ({
          path: import.meta.resolve(args.path),
          external: true,
        }));
      },
    };
    const built = await esbuild({
      stdin: {
        contents: [
          'export { i18n } from "@hikoo-core/ai-weaver-ui";',
          'export { PaperToastProvider, UiBridgeProvider } from "@hikoo-core/ai-weaver-ui/react";',
          'export { WorkspaceSandboxCard } from "./components/WorkspaceSandboxCard.tsx";',
          'export { WorkspaceFilesPane } from "./components/WorkspaceFilesPane.tsx";',
          'export { WorkspaceFilesConfirmDialogs } from "./components/WorkspaceFilesConfirmDialogs.tsx";',
          'export { WorkspaceCleanupPanel } from "./components/WorkspaceCleanupPanel.tsx";',
          'export { WorkspaceDetail } from "./components/WorkspaceDetail.tsx";',
          'export { errorText, formatRegisterExistingError, localizeWorkspaceReason, resolveWorkspaceSandboxDraft } from "./library-types.ts";',
          'export { clearExportExcludesState, parseExportExcludeBatch, replaceExportExcludeRule, resolvePendingExportExcludes, switchExportExcludeInlineEdit } from "./library-validation.ts";',
        ].join("\n"),
        resolveDir: UI_SRC,
        loader: "ts",
      },
      bundle: true,
      write: false,
      format: "esm",
      platform: "node",
      jsx: "automatic",
      plugins: [plugin],
    });
    return import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString("base64")}`);
  })();
  return cachedBundle;
}

class FakeNode {
  constructor(nodeType, nodeName, ownerDocument, text = "") {
    this.nodeType = nodeType;
    this.nodeName = nodeName;
    this.ownerDocument = ownerDocument;
    this.parentNode = null;
    this.childNodes = [];
    this._text = text;
  }
  get firstChild() { return this.childNodes[0] ?? null; }
  get lastChild() { return this.childNodes[this.childNodes.length - 1] ?? null; }
  get nextSibling() {
    if (!this.parentNode) return null;
    const i = this.parentNode.childNodes.indexOf(this);
    return i >= 0 ? this.parentNode.childNodes[i + 1] ?? null : null;
  }
  get previousSibling() {
    if (!this.parentNode) return null;
    const i = this.parentNode.childNodes.indexOf(this);
    return i > 0 ? this.parentNode.childNodes[i - 1] ?? null : null;
  }
  get isConnected() {
    let cur = this;
    while (cur.parentNode) cur = cur.parentNode;
    return cur === this.ownerDocument || cur === this.ownerDocument?.documentElement;
  }
  get nodeValue() { return this._text; }
  set nodeValue(v) { this._text = String(v ?? ""); }
  get textContent() {
    return this.nodeType === 3 ? this._text : this.childNodes.map((c) => c.textContent).join("");
  }
  set textContent(v) {
    if (this.nodeType === 3) {
      this._text = String(v ?? "");
    } else {
      for (const c of this.childNodes) c.parentNode = null;
      this.childNodes = [];
      if (v) this.appendChild(new FakeNode(3, "#text", this.ownerDocument, String(v)));
    }
  }
  appendChild(child) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  insertBefore(child, before) {
    if (!before) return this.appendChild(child);
    if (child.parentNode) child.parentNode.removeChild(child);
    const idx = this.childNodes.indexOf(before);
    child.parentNode = this;
    if (idx < 0) this.childNodes.push(child);
    else this.childNodes.splice(idx, 0, child);
    return child;
  }
  removeChild(child) {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) this.childNodes.splice(idx, 1);
    child.parentNode = null;
    return child;
  }
  contains(other) {
    let cur = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
}

class FakeElement extends FakeNode {
  constructor(tag, ownerDocument, focusedLog) {
    super(1, tag.toUpperCase(), ownerDocument);
    this.tagName = tag.toUpperCase();
    this.namespaceURI = "http://www.w3.org/1999/xhtml";
    this.attrs = new Map();
    this.dataset = {};
    this.style = { setProperty() {}, removeProperty() {} };
    this.disabled = false;
    this.value = "";
    this.checked = false;
    this.inert = false;
    this._focusedLog = focusedLog;
  }
  get id() { return this.attrs.get("id") ?? ""; }
  set id(v) { this.attrs.set("id", String(v)); }
  get children() { return this.childNodes.filter((c) => c instanceof FakeElement); }
  get name() { return this.attrs.get("name") ?? ""; }
  set name(v) { this.attrs.set("name", String(v)); }
  get className() { return this.attrs.get("class") ?? ""; }
  set className(v) { this.attrs.set("class", String(v)); }
  get classList() {
    const tokens = () => this.className.split(/\s+/).filter(Boolean);
    return {
      contains: (cls) => tokens().includes(cls),
      add: (...clss) => { this.className = [...new Set([...tokens(), ...clss])].join(" "); },
      remove: (...clss) => { this.className = tokens().filter((c) => !clss.includes(c)).join(" "); },
      toggle: (cls, force) => {
        const has = tokens().includes(cls);
        const want = force ?? !has;
        if (want && !has) this.classList.add(cls);
        else if (!want && has) this.classList.remove(cls);
        return want;
      },
    };
  }
  setAttribute(k, v) { this.attrs.set(k, String(v)); }
  getAttribute(k) { return this.attrs.get(k) ?? null; }
  hasAttribute(k) { return this.attrs.has(k); }
  removeAttribute(k) { this.attrs.delete(k); }
  addEventListener() {}
  removeEventListener() {}
  focus() {
    this._focusedLog.push({ id: this.id, tag: this.tagName });
    if (this.ownerDocument) this.ownerDocument.activeElement = this;
  }
  blur() {}
  select() {}
  scrollIntoView() {}
  getBoundingClientRect() { return { left: 0, top: 0, right: 100, bottom: 32, width: 100, height: 32 }; }
  closest() { return null; }
  querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null; }
  querySelectorAll(sel) {
    if (sel.startsWith("#")) return this.findAll((el) => el.id === sel.slice(1));
    return [];
  }
  findAll(pred) {
    const out = [];
    const walk = (n) => {
      if (n instanceof FakeElement && pred(n)) out.push(n);
      for (const c of n.childNodes) walk(c);
    };
    walk(this);
    return out;
  }
}

class FakeIFrame extends FakeElement {}

class FakeDocument extends FakeNode {
  constructor(focusedLog) {
    super(9, "#document", null);
    this._focusedLog = focusedLog;
    this.activeElement = null;
    this.documentElement = new FakeElement("html", this, focusedLog);
    this.body = new FakeElement("body", this, focusedLog);
    this.documentElement.appendChild(this.body);
    this.appendChild(this.documentElement);
    this.defaultView = null;
  }
  createElement(tag) { return new FakeElement(tag, this, this._focusedLog); }
  createElementNS(_ns, tag) { return new FakeElement(tag, this, this._focusedLog); }
  createTextNode(text) { return new FakeNode(3, "#text", this, text); }
  getElementById(id) { return this.body.findAll((el) => el.id === id)[0] ?? null; }
  querySelector(sel) { return this.body.querySelector(sel); }
  querySelectorAll(sel) { return this.body.querySelectorAll(sel); }
  addEventListener() {}
  removeEventListener() {}
}

async function withFakeDom(fn) {
  const focusedLog = [];
  const doc = new FakeDocument(focusedLog);
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  const raf = (cb) => setTimeout(() => cb(Date.now()), 0);
  const cancelRaf = (id) => clearTimeout(id);
  const win = {
    document: doc,
    Node: FakeNode,
    Element: FakeElement,
    HTMLElement: FakeElement,
    HTMLIFrameElement: FakeIFrame,
    HTMLInputElement: FakeElement,
    HTMLTextAreaElement: FakeElement,
    HTMLSelectElement: FakeElement,
    SVGElement: FakeElement,
    requestAnimationFrame: raf,
    cancelAnimationFrame: cancelRaf,
    addEventListener() {},
    removeEventListener() {},
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  };
  doc.defaultView = win;
  const keys = [
    "window", "document", "Node", "Element", "HTMLElement", "HTMLIFrameElement",
    "HTMLInputElement", "HTMLTextAreaElement", "HTMLSelectElement", "SVGElement",
    "requestAnimationFrame", "cancelAnimationFrame", "IS_REACT_ACT_ENVIRONMENT",
  ];
  const saved = new Map();
  for (const k of keys) if (k in globalThis) saved.set(k, globalThis[k]);
  globalThis.window = win;
  globalThis.document = doc;
  globalThis.Node = FakeNode;
  globalThis.Element = FakeElement;
  globalThis.HTMLElement = FakeElement;
  globalThis.HTMLIFrameElement = FakeIFrame;
  globalThis.HTMLInputElement = FakeElement;
  globalThis.HTMLTextAreaElement = FakeElement;
  globalThis.HTMLSelectElement = FakeElement;
  globalThis.SVGElement = FakeElement;
  globalThis.requestAnimationFrame = raf;
  globalThis.cancelAnimationFrame = cancelRaf;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    return await fn({ doc, container, focusedLog });
  } finally {
    for (const k of keys) {
      if (saved.has(k)) globalThis[k] = saved.get(k);
      else delete globalThis[k];
    }
  }
}

const reactProps = (el) => {
  const k = Object.keys(el).find((key) => key.startsWith("__reactProps$"));
  return k ? el[k] : {};
};
const flush = async (n = 8) => {
  for (let i = 0; i < n; i++) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 10));
};

function makeDetail() {
  return {
    id: "ws-1",
    name: "Test WS",
    rootPath: "/tmp/test-ws",
    rootMissing: false,
    archived: false,
    relayThreadCount: 0,
    userTags: [],
    entries: [],
    activeSessions: [],
    worktrees: [],
    identityIds: [],
    associatedIdentities: [],
    repos: [],
    workspace: {
      id: "ws-1",
      name: "Test WS",
      rootPath: "/tmp/test-ws",
      repos: [],
      sandbox: {
        fileScope: "workspace-plus",
        extraWritePaths: [],
        localPortMode: "restricted",
        allowedLocalPorts: [],
        egressMode: "normal",
        allowedDomains: [],
      },
    },
  };
}

describe("Library patrol UI fixes (PLG-11 UI & PLG-16)", () => {
  it("PLG-16a: DirectoryPickerField pick adds extraWritePath immediately without extra click", async () => {
    const { PaperToastProvider, UiBridgeProvider, WorkspaceSandboxCard, i18n } = await loadBundle();
    i18n.set("zh-CN");
    await withFakeDom(async ({ container }) => {
      const patches = [];
      const bridge = {
        platform: "darwin",
        nodeId: "local",
        chooseDirectory: async () => "/tmp/picked-cache",
        invoke: async () => ({}),
        onEvent: () => () => {},
        getPreferences: async () => DEFAULT_UI_PREFERENCES,
        setPreferences: async (p) => ({ ...DEFAULT_UI_PREFERENCES, ...p }),
        onPreferencesChange: () => () => {},
      };
      const draft = {
        fileScope: "workspace-plus",
        extraWritePaths: [],
        localPortMode: "restricted",
        allowedLocalPorts: [],
        egressMode: "normal",
        allowedDomains: [],
      };
      const root = createRoot(container);
      try {
        await act(async () => {
          root.render(
            createElement(
              UiBridgeProvider,
              { bridge, scrollbars: "native" },
              createElement(
                PaperToastProvider,
                null,
                createElement(WorkspaceSandboxCard, {
                  detail: makeDetail(),
                  inspectLoading: false,
                  inspectError: null,
                  draft,
                  dirty: false,
                  onPatchDraft: (patch) => patches.push(patch),
                }),
              ),
            ),
          );
          await flush();
        });
        const pickBtn = container.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("选择目录"))[0];
        assert.ok(pickBtn, "expected choose directory button");
        await act(async () => {
          await reactProps(pickBtn).onClick?.();
          await flush();
        });
        assert.deepEqual(
          patches.some((p) => Array.isArray(p.extraWritePaths) && p.extraWritePaths.includes("/tmp/picked-cache")),
          true,
          "choosing a directory via picker must immediately append it to extraWritePaths",
        );
      } finally {
        await act(async () => { root.unmount(); });
      }
    });
  });

  it("PLG-16b: pending extraWritePath & pendingPort mark WorkspaceDetail dirty and auto-commit or block with focus on main Save", async () => {
    const { PaperToastProvider, UiBridgeProvider, WorkspaceDetail, i18n } = await loadBundle();
    i18n.set("zh-CN");
    await withFakeDom(async ({ doc, container, focusedLog }) => {
      let dirtyFlag = false;
      const savedPayloads = [];
      const detail = makeDetail();
      const bridge = {
        platform: "darwin",
        nodeId: "local",
        invoke: async (method, params) => {
          if (method === "workspaces.update") {
            savedPayloads.push(params);
            return {
              ...detail,
              workspace: {
                ...detail.workspace,
                sandbox: params.sandbox ?? detail.workspace.sandbox,
              },
            };
          }
          if (method === "workspaces.cleanup.inspect") {
            return {
              workspaceId: detail.id,
              rootPath: detail.rootPath,
              planRevision: "rev-1",
              hasBoundGroup: false,
              activeSessionCount: 0,
              activeSessions: [],
              relayActive: false,
              historianRunning: false,
              reclaimableBytes: 0,
              reclaimableCount: 0,
              totalBytes: 0,
              categories: [],
              items: [],
              tmpLink: { exists: false },
              externWorktrees: [],
              sandbox: { supported: true, enabled: true, seatCoverage: [], defaultWritePaths: [], extraWritePaths: [], cacheWritePaths: [] },
            };
          }
          if (method === "workspaces.files.list") return { rootPath: detail.rootPath, entries: [], repos: [], totalBytes: 0 };
          return {};
        },
        onEvent: () => () => {},
        getPreferences: async () => DEFAULT_UI_PREFERENCES,
        setPreferences: async (p) => ({ ...DEFAULT_UI_PREFERENCES, ...p }),
        onPreferencesChange: () => () => {},
      };
      const root = createRoot(container);
      try {
        await act(async () => {
          root.render(
            createElement(
              UiBridgeProvider,
              { bridge, scrollbars: "native" },
              createElement(
                PaperToastProvider,
                null,
                createElement(WorkspaceDetail, {
                  detail,
                  allTags: [],
                  embedded: false,
                  onRefresh: () => {},
                  onSaved: () => {},
                  onUnregister: () => {},
                  onOpenClone: () => {},
                  onDirtyChange: (d) => { dirtyFlag = d; },
                  onStatus: () => {},
                }),
              ),
            ),
          );
          await flush();
        });

        // Switch to "概览与清理" sub-tab where WorkspaceSandboxCard lives, then open AdvancedSection if collapsed
        const overviewTab = container.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("概览与清理"))[0];
        assert.ok(overviewTab, "expected overview sub-tab button");
        await act(async () => {
          reactProps(overviewTab).onClick?.();
          await flush();
        });
        const advToggle = container.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("沙箱"))[0];
        if (advToggle) {
          await act(async () => {
            reactProps(advToggle).onClick?.();
            await flush();
          });
        }

        // 1) Type an invalid port without clicking small "添加端口" -> marks dirty; clicking main Save blocks & focuses port input
        const portInput = container.findAll(
          (el) => el.tagName === "INPUT" && (el.type === "number" || el.getAttribute("type") === "number"),
        )[0];
        assert.ok(portInput, "expected local port input");
        await act(async () => {
          reactProps(portInput).onChange?.({ target: { value: "99999" } });
          await flush();
        });
        assert.equal(dirtyFlag, true, "unadded pendingPort must report dirty to WorkspaceDetail");

        const saveBtn = container.findAll((el) => el.getAttribute("data-action") === "page-save")[0];
        assert.ok(saveBtn, "expected PageSaveBar save button");
        await act(async () => {
          reactProps(saveBtn).onClick?.();
          await flush();
        });
        assert.equal(savedPayloads.length, 0, "invalid pendingPort must block save");
        assert.equal(focusedLog.some((item) => item.id === portInput.id), true, "invalid pendingPort must focus port input");

        // 2) Replace with valid pendingPort & valid pendingPath without clicking small Add buttons -> main Save includes both
        const pathInput = container.findAll((el) => el.tagName === "INPUT" && el.className.includes("sp-directory-input"))
          .find((el) => (el.placeholder ?? el.getAttribute("placeholder") ?? "").includes("额外允许写入"));
        assert.ok(pathInput, "expected extra write path input");
        await act(async () => {
          reactProps(pathInput).onChange?.({ target: { value: "/tmp/typed-extra-dir" } });
          reactProps(portInput).onChange?.({ target: { value: "5432" } });
          await flush();
        });
        await act(async () => {
          reactProps(saveBtn).onClick?.();
          await flush();
        });

        // Because sandbox is relaxing boundaries, confirm the relax dialog (portaled to doc.body)
        const confirmBtn = doc.body.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("确认保存"))[0];
        if (confirmBtn) {
          await act(async () => {
            reactProps(confirmBtn).onClick?.();
            await flush();
          });
        }
        assert.equal(savedPayloads.length, 1, "main Save must persist flushed pendingPath & pendingPort");
        assert.deepEqual(savedPayloads[0].sandbox.extraWritePaths, ["/tmp/typed-extra-dir"]);
        assert.deepEqual(savedPayloads[0].sandbox.allowedLocalPorts, [5432]);
      } finally {
        await act(async () => { root.unmount(); });
      }
    });
  });

  it("PLG-16c: LibraryApp CloneMaterialDrawer onCloned closes drawer via setDrawer(null)", async () => {
    const src = await readFile(join(UI_SRC, "LibraryApp.tsx"), "utf8");
    const match = src.match(/<CloneMaterialDrawer[\s\S]*?onCloned=\{([\s\S]*?)\}\s*\/>/);
    assert.ok(match, "expected CloneMaterialDrawer JSX");
    assert.match(match[1], /setDrawer\(null\)/, "CloneMaterialDrawer onCloned must close drawer with setDrawer(null)");
  });

  it("PLG-11 UI: WorkspaceFilesPane does not mislabel gitStatusUnknown repo as 无远端跟踪", async () => {
    const { PaperToastProvider, UiBridgeProvider, WorkspaceFilesPane, i18n } = await loadBundle();
    i18n.set("zh-CN");
    await withFakeDom(async ({ container }) => {
      const detail = makeDetail();
      const bridge = {
        platform: "darwin",
        nodeId: "local",
        invoke: async (method) => {
          if (method === "workspaces.files.list") {
            return {
              rootPath: detail.rootPath,
              entries: [],
              repos: [
                {
                  relativePath: "app",
                  branch: undefined,
                  dirtyCount: 0,
                  unpushedCount: 0,
                  hasUpstream: false,
                  gitStatusUnknown: true,
                  isCloned: false,
                },
              ],
              totalBytes: 0,
            };
          }
          return {};
        },
        onEvent: () => () => {},
        getPreferences: async () => DEFAULT_UI_PREFERENCES,
        setPreferences: async (p) => ({ ...DEFAULT_UI_PREFERENCES, ...p }),
        onPreferencesChange: () => () => {},
      };
      const root = createRoot(container);
      try {
        await act(async () => {
          root.render(
            createElement(
              UiBridgeProvider,
              { bridge, scrollbars: "native" },
              createElement(
                PaperToastProvider,
                null,
                createElement(WorkspaceFilesPane, {
                  active: true,
                  detail,
                  onRefresh: () => {},
                  onStatus: () => {},
                  onGoRebindRoot: () => {},
                }),
              ),
            ),
          );
          await flush();
        });
        assert.doesNotMatch(container.textContent, /无远端跟踪/, "gitStatusUnknown repo must NOT show 无远端跟踪");
        assert.match(container.textContent, /Git 状态未知/);
      } finally {
        await act(async () => { root.unmount(); });
      }
    });
  });

  it("多审-13: WorkspaceFilesConfirmDialogs & WorkspaceCleanupPanel show Git 状态未知 instead of 无上游", async () => {
    const {
      PaperToastProvider,
      UiBridgeProvider,
      WorkspaceFilesConfirmDialogs,
      WorkspaceCleanupPanel,
      i18n,
    } = await loadBundle();
    i18n.set("zh-CN");
    const bridge = {
      platform: "darwin",
      nodeId: "local",
      invoke: async () => ({}),
      onEvent: () => () => {},
      getPreferences: async () => DEFAULT_UI_PREFERENCES,
      setPreferences: async (p) => ({ ...DEFAULT_UI_PREFERENCES, ...p }),
      onPreferencesChange: () => () => {},
    };

    // 1) WorkspaceFilesConfirmDialogs: dirtyRepos with gitStatusUnknown=true
    await withFakeDom(async ({ doc, container }) => {
      const root = createRoot(container);
      try {
        await act(async () => {
          root.render(
            createElement(
              UiBridgeProvider,
              { bridge, scrollbars: "native" },
              createElement(WorkspaceFilesConfirmDialogs, {
                pendingDiscard: null,
                pendingTrash: {
                  paths: ["app/note.txt"],
                  dirtyConfirm: {
                    confirmToken: "tok-1",
                    dirtyRepos: [
                      {
                        relativePath: "app",
                        name: "app",
                        branch: "main",
                        dirtyCount: 0,
                        unpushedCount: 0,
                        hasUpstream: false,
                        gitStatusUnknown: true,
                      },
                    ],
                  },
                },
                trashing: false,
                selectionCtx: { dirEntries: {}, dirMeta: {}, showHidden: false, onlyChanged: false },
                onCancelDiscard: () => {},
                onConfirmDiscard: () => {},
                onCancelTrash: () => {},
                onConfirmTrash: () => {},
              }),
            ),
          );
          await flush();
        });
        assert.match(doc.body.textContent, /Git 状态未知/, "confirm dialog must render Git 状态未知");
        assert.doesNotMatch(
          doc.body.textContent,
          /未关联远程 upstream 分支/,
          "confirm dialog must NOT mislabel gitStatusUnknown as 无上游",
        );
      } finally {
        await act(async () => { root.unmount(); });
      }
    });

    // 2) WorkspaceCleanupPanel: risk + affectedRepos with gitStatusUnknown=true vs genuine no-upstream
    await withFakeDom(async ({ doc, container }) => {
      const detail = makeDetail();
      const inspect = {
        workspaceId: detail.id,
        rootPath: detail.rootPath,
        planRevision: "rev-1",
        totalBytes: 2048,
        recommendedReclaimBytes: 0,
        ownership: "hikoo-managed",
        hikooManagedReclaimBytes: 0,
        archived: false,
        groupCompleted: false,
        hasBoundGroup: false,
        activeSessionCount: 0,
        activeSessions: [],
        relayActive: false,
        historianRunning: false,
        tmpLink: { exists: false, valid: false, path: "" },
        externWorktrees: [],
        sandbox: detail.workspace.sandbox,
        categories: [
          {
            id: "clonedRepos",
            bytes: 2048,
            itemCount: 1,
            items: [
              {
                id: "repo-unknown",
                categoryId: "clonedRepos",
                label: "repo-unknown",
                relativePath: "repo-unknown",
                bytes: 2048,
                defaultChecked: false,
                selectable: true,
                requiresConfirm: true,
                risk: {
                  kind: "dirty_git",
                  branch: "main",
                  dirtyCount: 0,
                  unpushedCount: 0,
                  hasUpstream: false,
                  gitStatusUnknown: true,
                },
                affectedRepos: [
                  {
                    relativePath: "repo-unknown",
                    name: "repo-unknown",
                    branch: "main",
                    dirtyCount: 0,
                    unpushedCount: 0,
                    hasUpstream: false,
                    gitStatusUnknown: true,
                  },
                ],
              },
            ],
          },
        ],
      };
      const root = createRoot(container);
      try {
        await act(async () => {
          root.render(
            createElement(
              UiBridgeProvider,
              { bridge, scrollbars: "native" },
              createElement(
                PaperToastProvider,
                null,
                createElement(WorkspaceCleanupPanel, {
                  detail,
                  inspect,
                  loading: false,
                  error: null,
                  onRefreshInspect: () => {},
                  onAfterCleanup: () => {},
                  onCleaned: () => {},
                  onUnregister: () => {},
                  onStatus: () => {},
                }),
              ),
            ),
          );
          await flush();
        });
        // Open cleanup details tree first, then expand clonedRepos category if collapsed
        const showTreeBtn = container.findAll(
          (el) => el.tagName === "BUTTON" && el.textContent.includes("展开明细"),
        )[0];
        if (showTreeBtn) {
          await act(async () => {
            reactProps(showTreeBtn).onClick?.();
            await flush();
          });
        }
        const toggleBtn = container.findAll((el) => el.className.includes("library-cleanup-cat-toggle"))[0];
        assert.ok(toggleBtn, "expected cleanup category toggle");
        if (toggleBtn.getAttribute("aria-expanded") !== "true") {
          await act(async () => {
            reactProps(toggleBtn).onClick?.();
            await flush();
          });
        }
        assert.match(container.textContent, /Git 状态未知/, "cleanup item risk must render Git 状态未知");
        assert.doesNotMatch(
          container.textContent,
          /未关联远程 upstream 分支/,
          "cleanup item risk must NOT render 无上游 when gitStatusUnknown=true",
        );

        // Select the item and open confirm dialog -> exercises formatRepoRiskStats
        const checkbox = container.findAll(
          (el) => el.tagName === "INPUT" && (el.type === "checkbox" || el.getAttribute("type") === "checkbox"),
        )[0];
        assert.ok(checkbox, "expected item checkbox");
        await act(async () => {
          reactProps(checkbox).onChange?.({ target: { checked: true } });
          await flush();
        });
        const executeBtn = container.findAll(
          (el) => el.tagName === "BUTTON" && el.textContent.includes("移入系统废纸篓"),
        )[0];
        assert.ok(executeBtn, "expected cleanup execute button");
        await act(async () => {
          reactProps(executeBtn).onClick?.();
          await flush();
        });
        assert.match(doc.body.textContent, /Git 状态未知/, "cleanup confirm dialog must render Git 状态未知");
        assert.doesNotMatch(
          doc.body.textContent,
          /未关联远程 upstream 分支/,
          "cleanup confirm dialog must NOT render 无上游 when gitStatusUnknown=true",
        );
      } finally {
        await act(async () => { root.unmount(); });
      }
    });

    // 3) Negative control: genuine no-upstream repo (gitStatusUnknown=false) still displays 无上游
    await withFakeDom(async ({ doc, container }) => {
      const root = createRoot(container);
      try {
        await act(async () => {
          root.render(
            createElement(
              UiBridgeProvider,
              { bridge, scrollbars: "native" },
              createElement(WorkspaceFilesConfirmDialogs, {
                pendingDiscard: null,
                pendingTrash: {
                  paths: ["local-only/note.txt"],
                  dirtyConfirm: {
                    confirmToken: "tok-2",
                    dirtyRepos: [
                      {
                        relativePath: "local-only",
                        name: "local-only",
                        branch: "main",
                        dirtyCount: 0,
                        unpushedCount: 0,
                        hasUpstream: false,
                        gitStatusUnknown: false,
                      },
                    ],
                  },
                },
                trashing: false,
                selectionCtx: { dirEntries: {}, dirMeta: {}, showHidden: false, onlyChanged: false },
                onCancelDiscard: () => {},
                onConfirmDiscard: () => {},
                onCancelTrash: () => {},
                onConfirmTrash: () => {},
              }),
            ),
          );
          await flush();
        });
        assert.match(doc.body.textContent, /未关联远程 upstream 分支/, "genuine no-upstream repo must still render 无上游");
        assert.doesNotMatch(doc.body.textContent, /Git 状态未知/, "genuine no-upstream repo must NOT render Git 状态未知");
      } finally {
        await act(async () => { root.unmount(); });
      }
    });
  });

  it("W4-02/28/30/31/32: WorkspaceDetail clears offline extraWritePaths on scope switch, cleanup/dialogs surface Git Stash risk, and new errors/reasons localize in zh-CN & en", async () => {
    const {
      PaperToastProvider,
      UiBridgeProvider,
      WorkspaceDetail,
      WorkspaceSandboxCard,
      WorkspaceCleanupPanel,
      WorkspaceFilesConfirmDialogs,
      errorText,
      localizeWorkspaceReason,
      resolveWorkspaceSandboxDraft,
      i18n,
    } = await loadBundle();
    const prevLocale = i18n.get();
    try {
      i18n.set("zh-CN");

      // W4-02a: draft normalization clears stale extraWritePaths on non-workspace-plus
      assert.deepEqual(
        resolveWorkspaceSandboxDraft({ fileScope: "workspace", extraWritePaths: ["/Volumes/Offline/cache"] }).extraWritePaths,
        [],
      );
      assert.deepEqual(
        resolveWorkspaceSandboxDraft({ fileScope: "workspace-plus", extraWritePaths: ["/Volumes/Disk/cache"] }).extraWritePaths,
        ["/Volumes/Disk/cache"],
      );
      assert.equal(resolveWorkspaceSandboxDraft(undefined).localPortMode, "all-local");
      assert.equal(resolveWorkspaceSandboxDraft({ localPortMode: "restricted" }).localPortMode, "restricted");

      // W4-02b: real WorkspaceDetail + WorkspaceSandboxCard switches workspace-plus (offline path) -> workspace and submits extraWritePaths: []
      await withFakeDom(async ({ container }) => {
        const savedPayloads = [];
        const baseDetail = makeDetail();
        const detail = {
          ...baseDetail,
          workspace: {
            ...baseDetail.workspace,
            sandbox: {
              ...baseDetail.workspace.sandbox,
              fileScope: "workspace-plus",
              extraWritePaths: ["/Volumes/OfflineDisk/cache"],
            },
          },
        };
        const bridge = {
          platform: "darwin",
          nodeId: "local",
          invoke: async (method, params) => {
            if (method === "workspaces.update") {
              savedPayloads.push(params);
              return {
                ...detail,
                workspace: { ...detail.workspace, sandbox: params.sandbox ?? detail.workspace.sandbox },
              };
            }
            if (method === "workspaces.cleanup.inspect") {
              return {
                workspaceId: detail.id,
                rootPath: detail.rootPath,
                planRevision: "rev-1",
                hasBoundGroup: false,
                activeSessionCount: 0,
                activeSessions: [],
                relayActive: false,
                historianRunning: false,
                reclaimableBytes: 0,
                totalBytes: 0,
                categories: [],
                tmpLink: { exists: false, valid: false, path: "" },
                externWorktrees: [],
                sandbox: detail.workspace.sandbox,
              };
            }
            if (method === "workspaces.files.list") return { rootPath: detail.rootPath, entries: [], repos: [], totalBytes: 0 };
            return {};
          },
          onEvent: () => () => {},
          getPreferences: async () => DEFAULT_UI_PREFERENCES,
          setPreferences: async (p) => ({ ...DEFAULT_UI_PREFERENCES, ...p }),
          onPreferencesChange: () => () => {},
        };
        const root = createRoot(container);
        try {
          await act(async () => {
            root.render(
              createElement(
                UiBridgeProvider,
                { bridge, scrollbars: "native" },
                createElement(
                  PaperToastProvider,
                  null,
                  createElement(WorkspaceDetail, {
                    detail,
                    allTags: [],
                    embedded: false,
                    onRefresh: () => {},
                    onSaved: () => {},
                    onUnregister: () => {},
                    onOpenClone: () => {},
                    onStatus: () => {},
                  }),
                ),
              ),
            );
            await flush();
          });
          const overviewTab = container.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("概览与清理"))[0];
          assert.ok(overviewTab, "expected overview sub-tab");
          await act(async () => {
            reactProps(overviewTab).onClick?.();
            await flush();
          });
          const advToggle = container.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("沙箱"))[0];
          if (advToggle) {
            await act(async () => {
              reactProps(advToggle).onClick?.();
              await flush();
            });
          }
          const workspaceScopeBtn = container.findAll(
            (el) => (el.tagName === "BUTTON" || el.getAttribute("role") === "radio") && el.textContent.trim() === "仅当前工作区",
          )[0];
          assert.ok(workspaceScopeBtn, "expected workspace fileScope option");
          await act(async () => {
            reactProps(workspaceScopeBtn).onClick?.();
            await flush();
          });
          const saveBtn = container.findAll((el) => el.getAttribute("data-action") === "page-save")[0];
          assert.ok(saveBtn, "expected PageSaveBar save button");
          await act(async () => {
            reactProps(saveBtn).onClick?.();
            await flush();
          });
          assert.equal(savedPayloads.length, 1);
          assert.equal(savedPayloads[0].sandbox.fileScope, "workspace");
          assert.deepEqual(savedPayloads[0].sandbox.extraWritePaths, []);
        } finally {
          await act(async () => { root.unmount(); });
        }
      });

      // W4-28: WorkspaceCleanupPanel (list + confirm dialog) & WorkspaceFilesConfirmDialogs show Git Stash risk in zh-CN & en
      const bridge = {
        platform: "darwin",
        nodeId: "local",
        invoke: async () => ({}),
        onEvent: () => () => {},
        getPreferences: async () => DEFAULT_UI_PREFERENCES,
        setPreferences: async (p) => ({ ...DEFAULT_UI_PREFERENCES, ...p }),
        onPreferencesChange: () => () => {},
      };
      const detail = makeDetail();
      const stashInspect = {
        workspaceId: detail.id,
        rootPath: detail.rootPath,
        planRevision: "rev-stash",
        totalBytes: 2048,
        recommendedReclaimBytes: 0,
        hasBoundGroup: false,
        activeSessionCount: 0,
        activeSessions: [],
        relayActive: false,
        historianRunning: false,
        tmpLink: { exists: false, valid: false, path: "" },
        externWorktrees: [],
        sandbox: detail.workspace.sandbox,
        categories: [
          {
            id: "clonedRepos",
            bytes: 2048,
            itemCount: 1,
            items: [
              {
                id: "repos/app",
                categoryId: "clonedRepos",
                label: "repos/app",
                relativePath: "repos/app",
                bytes: 2048,
                defaultChecked: false,
                selectable: true,
                requiresConfirm: true,
                risk: { kind: "dirty_git", branch: "main", dirtyCount: 0, unpushedCount: 0, hasUpstream: true, hasStash: true },
                affectedRepos: [
                  { relativePath: "repos/app", name: "app", branch: "main", dirtyCount: 0, unpushedCount: 0, hasUpstream: true, hasStash: true },
                ],
              },
            ],
          },
        ],
      };

      for (const [locale, expectedStash, expectedTargetPtr, expectedProtected, expectedMismatch, expectedWorkdir] of [
        ["zh-CN", /存在未清理的 Git Stash 暂存/, /Git 工作树或子模块/, /受保护的位置重叠/, /仓库「app」.*旧仓库的工作树/, /专属工作目录/],
        ["en", /Unapplied Git stash entries/, /linked to an external repository/i, /protected location/i, /repository “app”.*previous repository/i, /working directory/i],
      ]) {
        const localeBridge = {
          ...bridge,
          getPreferences: async () => ({ ...DEFAULT_UI_PREFERENCES, locale }),
          setPreferences: async (p) => ({ ...DEFAULT_UI_PREFERENCES, locale, ...p }),
        };
        i18n.set(locale);
        await withFakeDom(async ({ doc, container }) => {
          const root = createRoot(container);
          try {
            await act(async () => {
              root.render(
                createElement(
                  UiBridgeProvider,
                  { bridge: localeBridge, scrollbars: "native" },
                  createElement(
                    PaperToastProvider,
                    null,
                    createElement(WorkspaceCleanupPanel, {
                      detail,
                      inspect: stashInspect,
                      loading: false,
                      error: null,
                      onRefreshInspect: () => {},
                      onAfterCleanup: () => {},
                      onCleaned: () => {},
                      onUnregister: () => {},
                      onStatus: () => {},
                    }),
                  ),
                ),
              );
              await flush();
            });
            const showTreeBtn = container.findAll(
              (el) =>
                el.tagName === "BUTTON" &&
                el.getAttribute("aria-expanded") === "false" &&
                (el.textContent.includes("展开明细") || /details|items|categor/i.test(el.textContent)),
            )[0];
            assert.ok(showTreeBtn, "expected cleanup showTreeBtn");
            await act(async () => {
              reactProps(showTreeBtn).onClick?.({ preventDefault() {}, stopPropagation() {} });
              await flush();
            });
            assert.match(container.textContent, expectedStash);
            assert.doesNotMatch(container.textContent, /手动挂载仓/);
            const checkbox = container.findAll((el) => el.tagName === "INPUT" && (el.type === "checkbox" || el.getAttribute("type") === "checkbox"))[0];
            assert.ok(checkbox);
            await act(async () => {
              reactProps(checkbox).onChange?.({ target: { checked: true } });
              await flush();
            });
            const executeBtn = container.findAll(
              (el) => el.tagName === "BUTTON" && (el.textContent.includes("移入系统废纸篓") || el.textContent.includes("Move")),
            )[0];
            assert.ok(executeBtn);
            await act(async () => {
              reactProps(executeBtn).onClick?.();
              await flush();
            });
            assert.match(doc.body.textContent, expectedStash);
          } finally {
            await act(async () => { root.unmount(); });
          }
        });

        await withFakeDom(async ({ doc, container }) => {
          const root = createRoot(container);
          try {
            await act(async () => {
              root.render(
                createElement(
                  UiBridgeProvider,
                  { bridge: localeBridge, scrollbars: "native" },
                  createElement(WorkspaceFilesConfirmDialogs, {
                    pendingDiscard: null,
                    pendingTrash: {
                      paths: ["repos/app"],
                      dirtyConfirm: {
                        confirmToken: "tok-stash",
                        dirtyRepos: [
                          { relativePath: "repos/app", name: "app", branch: "main", dirtyCount: 0, unpushedCount: 0, hasUpstream: true, hasStash: true },
                        ],
                      },
                    },
                    trashing: false,
                    selectionCtx: { dirEntries: {}, dirMeta: {}, showHidden: false, onlyChanged: false },
                    onCancelDiscard: () => {},
                    onConfirmDiscard: () => {},
                    onCancelTrash: () => {},
                    onConfirmTrash: () => {},
                  }),
                ),
              );
              await flush();
            });
            assert.match(doc.body.textContent, expectedStash);
          } finally {
            await act(async () => { root.unmount(); });
          }
        });

        assert.match(errorText({ details: { code: "TARGET_GIT_POINTER" } }), expectedTargetPtr);
        const protectedMsg = errorText({ code: "FAILED_PRECONDITION", message: "目标与受保护的位置重叠。", details: { code: "TARGET_PROTECTED" } });
        assert.match(protectedMsg, expectedProtected);
        if (locale === "en") assert.doesNotMatch(protectedMsg, /[\u4e00-\u9fff]/);
        assert.match(errorText({ details: { code: "REPO_WORKTREE_COMMON_DIR_MISMATCH", repoId: "app" } }), expectedMismatch);
        assert.match(localizeWorkspaceReason("MEMBER_WORKDIR"), expectedWorkdir);
      }

      // UX-03: English mode must not leak raw Chinese Seatbelt reason from backend probe
      i18n.set("en");
      await withFakeDom(async ({ container }) => {
        const enBridge = {
          ...bridge,
          getPreferences: async () => ({ ...DEFAULT_UI_PREFERENCES, locale: "en" }),
          setPreferences: async (p) => ({ ...DEFAULT_UI_PREFERENCES, locale: "en", ...p }),
        };
        const root = createRoot(container);
        try {
          await act(async () => {
            root.render(
              createElement(
                UiBridgeProvider,
                { bridge: enBridge, scrollbars: "native" },
                createElement(
                  PaperToastProvider,
                  null,
                  createElement(WorkspaceSandboxCard, {
                    detail,
                    sandboxInspect: {
                      supported: false,
                      enabled: true,
                      defaultWritePaths: [],
                      extraWritePaths: [],
                      cacheWritePaths: [],
                      reason: "当前进程已在 Seatbelt 内，无法叠加工作区沙箱。",
                    },
                    inspectLoading: false,
                    inspectError: null,
                    draft: {
                      fileScope: "workspace",
                      extraWritePaths: [],
                      localPortMode: "restricted",
                      allowedLocalPorts: [],
                      egressMode: null,
                      allowedDomains: [],
                    },
                    dirty: false,
                    onPatchDraft: () => {},
                  }),
                ),
              ),
            );
            await flush();
          });
          assert.doesNotMatch(container.textContent, /当前进程已在 Seatbelt 内/);
          assert.match(container.textContent, /native engine permissions|local proxy/i);
        } finally {
          await act(async () => { root.unmount(); });
        }
      });
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("W16-M09: export excludes split ZH/EN commas, preserve inline edits on switch/save, and clear all including pending text", async () => {
    const {
      clearExportExcludesState,
      parseExportExcludeBatch,
      resolvePendingExportExcludes,
      switchExportExcludeInlineEdit,
    } = await loadBundle();
    // Positive: ZH/EN commas + newlines split & dedupe cleanly; inline edit commits on chip switch + whole-page save
    assert.deepEqual(parseExportExcludeBatch("dist，*.log"), ["dist", "*.log"]);
    assert.deepEqual(parseExportExcludeBatch("node_modules, dist\n*.log，dist"), ["node_modules", "dist", "*.log"]);
    const switched = switchExportExcludeInlineEdit(["docs/a,b", "dist"], 0, "docs/c,d", 1);
    assert.deepEqual(switched, { ok: true, rules: ["docs/c,d", "dist"], nextIndex: 1, nextValue: "dist" });
    const flushed = resolvePendingExportExcludes({
      rules: switched.rules,
      editingIndex: switched.nextIndex,
      editingValue: "build",
      pendingBatchText: "dist，*.log",
    });
    assert.deepEqual(flushed, { ok: true, rules: ["docs/c,d", "build", "dist", "*.log"] });

    // Boundary 1 (M-1): Clear All empties both rules and pending batch text so subsequent save yields []
    const cleared = clearExportExcludesState();
    assert.deepEqual(
      resolvePendingExportExcludes({
        rules: cleared.exportExcludes,
        editingIndex: cleared.editingExcludeIndex,
        editingValue: cleared.editingExcludeValue,
        pendingBatchText: cleared.pendingExcludeText,
      }),
      { ok: true, rules: [] },
    );

    // Boundary 2 (M-2): invalid inline edit blocks chip switch instead of silently dropping edits
    const blocked = switchExportExcludeInlineEdit(["docs/a,b", "dist"], 0, "../escape", 1);
    assert.equal(blocked.ok, false);
    assert.equal(blocked.error.issue, "invalid");
  });

  it("J-13: registerExisting precondition error explains missing .hikoo/workspace.json instead of generic precondition copy", async () => {
    const { errorText, formatRegisterExistingError, i18n } = await loadBundle();
    const prev = i18n.get();
    try {
      i18n.set("zh-CN");
      const missingErr = { code: "FAILED_PRECONDITION", message: "所选目录没有工作区配置。" };
      const zhMsg = formatRegisterExistingError(missingErr);
      assert.match(zhMsg, /\.hikoo\/workspace\.json/);
      assert.doesNotMatch(zhMsg, /缺少必要前置条件/);
      assert.equal(errorText(missingErr), zhMsg);
      i18n.set("en");
      const enMsg = formatRegisterExistingError(missingErr);
      assert.match(enMsg, /\.hikoo\/workspace\.json/);
      assert.doesNotMatch(enMsg, /required precondition is not met/i);
    } finally {
      i18n.set(prev);
    }
  });
});
