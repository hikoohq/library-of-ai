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
          'export { WorkspaceDetail } from "./components/WorkspaceDetail.tsx";',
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
});
