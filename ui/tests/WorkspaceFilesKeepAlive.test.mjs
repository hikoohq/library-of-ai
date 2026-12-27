import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { build as esbuild } from "esbuild";
import { DEFAULT_UI_PREFERENCES } from "@hikoo-core/ai-law-contracts";

let cachedPanePromise;
function loadWorkspaceFilesPane() {
  if (cachedPanePromise) return cachedPanePromise;
  cachedPanePromise = (async () => {
    const resolveDir = fileURLToPath(new URL("../src", import.meta.url));
    const built = await esbuild({
      stdin: {
        contents: [
          'export { PaperToastProvider, UiBridgeProvider, getKeepViewAliveSnapshot } from "@hikoo-core/ai-weaver-ui/react";',
          'export { WorkspaceFilesPane } from "./components/WorkspaceFilesPane.tsx";',
        ].join("\n"),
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
          name: "external-react",
          setup(b) {
            b.onResolve({ filter: /^(react|react\/jsx-runtime|react-dom|react-dom\/client|react-dom\/server)$/ }, ({ path }) => ({
              path: import.meta.resolve(path),
              external: true,
            }));
          },
        },
      ],
    });
    return import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].contents).toString("base64")}`);
  })();
  return cachedPanePromise;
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
    if (this.nodeType === 3) this._text = String(v ?? "");
    else {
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
  append(...nodes) {
    for (const n of nodes) {
      if (typeof n === "string") this.appendChild(new FakeNode(3, "#text", this.ownerDocument, n));
      else if (n) this.appendChild(n);
    }
  }
  remove() {
    if (this.parentNode) this.parentNode.removeChild(this);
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
  constructor(tag, ownerDocument) {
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
  }
  get id() { return this.attrs.get("id") ?? ""; }
  set id(v) { this.attrs.set("id", String(v)); }
  get className() { return this.attrs.get("class") ?? ""; }
  set className(v) { this.attrs.set("class", String(v)); }
  setAttribute(k, v) { this.attrs.set(k, String(v)); }
  getAttribute(k) { return this.attrs.get(k) ?? null; }
  hasAttribute(k) { return this.attrs.has(k); }
  removeAttribute(k) { this.attrs.delete(k); }
  addEventListener() {}
  removeEventListener() {}
  focus() {}
  blur() {}
  select() {}
  scrollIntoView() {}
  getBoundingClientRect() { return { left: 0, top: 0, right: 200, bottom: 32, width: 200, height: 32 }; }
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

class FakeDocument extends FakeNode {
  constructor() {
    super(9, "#document", null);
    this.activeElement = null;
    this.documentElement = new FakeElement("html", this);
    this.body = new FakeElement("body", this);
    this.documentElement.appendChild(this.body);
    this.appendChild(this.documentElement);
    this.defaultView = null;
  }
  createElement(tag) { return new FakeElement(tag, this); }
  createElementNS(_ns, tag) { return new FakeElement(tag, this); }
  createTextNode(text) { return new FakeNode(3, "#text", this, text); }
  createDocumentFragment() { return new FakeNode(11, "#document-fragment", this); }
  getElementById(id) { return this.body.findAll((el) => el.id === id)[0] ?? null; }
  querySelector(sel) { return this.body.querySelector(sel); }
  querySelectorAll(sel) { return this.body.querySelectorAll(sel); }
  addEventListener() {}
  removeEventListener() {}
}

async function withFakeDom(fn) {
  const doc = new FakeDocument();
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  const raf = (cb) => setTimeout(() => cb(Date.now()), 0);
  const cancelRaf = (id) => clearTimeout(id);
  class FakeIFrame extends FakeElement {}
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
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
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
  Object.assign(globalThis, {
    window: win,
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
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  try {
    return await fn({ container });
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

const flush = async (ms = 20) => {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
  await new Promise((r) => setTimeout(r, ms));
};

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test("W7-16: WorkspaceFilesPane keeps embedded view alive while dirty, saving, or after failed save, and releases after save succeeds or discard", async () => {
  const { PaperToastProvider, UiBridgeProvider, getKeepViewAliveSnapshot, WorkspaceFilesPane } = await loadWorkspaceFilesPane();
  const keepAliveLog = [];
  let writeDeferred = null;
  let failWrite = false;
  let fileContent = "hello world\n";
  let fileEtag = "etag-1";

  const bridge = {
    platform: "darwin",
    nodeId: "local",
    setViewKeepAlive: async (keepAlive, reason) => {
      keepAliveLog.push({ keepAlive, reason });
    },
    invoke: async (method, params) => {
      if (method === "workspaces.files.list") {
        return {
          relativePath: "",
          hasDocsDir: false,
          hiddenCount: 0,
          truncated: false,
          repos: [],
          entries: [
            {
              name: "notes.md",
              relativePath: "notes.md",
              kind: "file",
              size: fileContent.length,
              mtime: "2026-12-27T08:00:00.000Z",
              selectable: true,
            },
          ],
        };
      }
      if (method === "workspaces.files.read") {
        return {
          name: "notes.md",
          relativePath: "notes.md",
          kind: "text",
          editable: true,
          tooLarge: false,
          isMarkdown: false,
          size: fileContent.length,
          mtime: "2026-12-27T08:00:00.000Z",
          etag: fileEtag,
          content: fileContent,
        };
      }
      if (method === "workspaces.files.write") {
        if (writeDeferred) await writeDeferred.promise;
        if (failWrite) throw new Error("disk conflict");
        fileContent = params.content;
        fileEtag = "etag-2";
        return { relativePath: "notes.md", size: fileContent.length, mtime: "2026-12-27T08:05:00.000Z", etag: fileEtag };
      }
      return {};
    },
    onEvent: () => () => {},
    getPreferences: async () => DEFAULT_UI_PREFERENCES,
    setPreferences: async (patch) => ({ ...DEFAULT_UI_PREFERENCES, ...patch }),
    onPreferencesChange: () => () => {},
  };

  const detail = {
    id: "ws-1",
    name: "Demo",
    rootPath: "/tmp/demo",
    rootMissing: false,
    workspace: { id: "ws-1", name: "Demo", rootPath: "/tmp/demo" },
    activeSessions: [],
    worktrees: [],
    repos: [],
  };

  await withFakeDom(async ({ container }) => {
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          createElement(
            UiBridgeProvider,
            { bridge },
            createElement(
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
          ),
        );
        await flush();
      });

      assert.equal(getKeepViewAliveSnapshot().keepAlive, false, "clean files pane must allow idle reclamation");

      // Open notes.md
      const fileBtn = container
        .findAll((el) => el.tagName === "BUTTON")
        .find((el) => el.textContent.includes("notes.md"));
      assert.ok(fileBtn, "notes.md row should render");
      await act(async () => {
        reactProps(fileBtn).onClick?.();
        await flush();
      });

      // Enter edit mode
      const editBtn = container
        .findAll((el) => el.tagName === "BUTTON")
        .find((el) => el.textContent.trim() === "编辑");
      assert.ok(editBtn, "Edit button should render");
      await act(async () => {
        reactProps(editBtn).onClick?.();
        await flush();
      });
      assert.equal(getKeepViewAliveSnapshot().keepAlive, false, "clean edit mode before typing stays reclaimable");

      // Type unsaved edits -> keep-alive MUST engage!
      const editor = container.findAll((el) => el.tagName === "TEXTAREA")[0];
      assert.ok(editor, "editor textarea should render");
      await act(async () => {
        reactProps(editor).onChange?.({ target: { value: "hello world\nunsaved line" } });
        await flush();
      });
      assert.equal(getKeepViewAliveSnapshot().keepAlive, true, "dirty file editor must engage view keep-alive");
      assert.equal(keepAliveLog.at(-1)?.keepAlive, true, "bridge.setViewKeepAlive(true) must be reported to desktop shell");

      // Click Save while write hangs -> keep-alive stays true during save
      writeDeferred = deferred();
      failWrite = true;
      const saveBtn = container
        .findAll((el) => el.tagName === "BUTTON")
        .find((el) => el.textContent.includes("保存"));
      assert.ok(saveBtn, "Save button should render");
      await act(async () => {
        reactProps(saveBtn).onClick?.();
        await flush();
      });
      assert.equal(getKeepViewAliveSnapshot().keepAlive, true, "saving in flight must remain keep-alive");

      // Fail save -> keep-alive MUST stay true because unsaved draft still exists!
      await act(async () => {
        writeDeferred.resolve();
        await flush();
      });
      assert.equal(getKeepViewAliveSnapshot().keepAlive, true, "failed save must keep view alive so draft is not lost");

      // Retry save and succeed -> keep-alive MUST release!
      writeDeferred = null;
      failWrite = false;
      const saveBtn2 = container
        .findAll((el) => el.tagName === "BUTTON")
        .find((el) => el.textContent.includes("保存"));
      await act(async () => {
        reactProps(saveBtn2).onClick?.();
        await flush();
      });
      assert.equal(getKeepViewAliveSnapshot().keepAlive, false, "successful save must release view keep-alive");
      assert.equal(keepAliveLog.at(-1)?.keepAlive, false, "bridge.setViewKeepAlive(false) must notify desktop shell");

      // Dirty again, then discard/revert -> keep-alive MUST release!
      const editor2 = container.findAll((el) => el.tagName === "TEXTAREA")[0];
      await act(async () => {
        reactProps(editor2).onChange?.({ target: { value: "hello world\nunsaved line\ntemp" } });
        await flush();
      });
      assert.equal(getKeepViewAliveSnapshot().keepAlive, true);
      await act(async () => {
        reactProps(editor2).onChange?.({ target: { value: "hello world\nunsaved line" } });
        await flush();
      });
      assert.equal(getKeepViewAliveSnapshot().keepAlive, false, "reverting to saved content must release view keep-alive");
    } finally {
      await act(async () => { root.unmount(); });
    }
  });
  assert.equal(getKeepViewAliveSnapshot().keepAlive, false, "unmount must never leak keep-alive refcount");
});
