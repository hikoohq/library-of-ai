import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

function installMinimalDom(t) {
  const g = globalThis;
  const keys = [
    "window", "document", "Node", "Element", "HTMLElement", "HTMLInputElement",
    "HTMLIFrameElement", "IS_REACT_ACT_ENVIRONMENT", "requestAnimationFrame", "cancelAnimationFrame",
  ];
  const saved = new Map(keys.filter((k) => k in g).map((k) => [k, g[k]]));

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
    get nextSibling() {
      const siblings = this.parentNode?.childNodes;
      return siblings ? (siblings[siblings.indexOf(this) + 1] ?? null) : null;
    }
    get nodeValue() { return this._text; }
    set nodeValue(v) { this._text = String(v ?? ""); }
    get textContent() {
      if (this.nodeType === 3 || this.nodeType === 8) return this._text;
      return this.childNodes.map((c) => c.textContent).join("");
    }
    set textContent(v) {
      if (this.nodeType === 3 || this.nodeType === 8) { this._text = String(v ?? ""); return; }
      for (const c of this.childNodes) c.parentNode = null;
      this.childNodes = [];
      if (v) this.appendChild(new FakeNode(3, "#text", this.ownerDocument, String(v)));
    }
    appendChild(child) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      this.childNodes.push(child);
      return child;
    }
    insertBefore(child, ref) {
      if (!ref) return this.appendChild(child);
      if (child.parentNode) child.parentNode.removeChild(child);
      const idx = this.childNodes.indexOf(ref);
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
      for (let cur = other; cur; cur = cur.parentNode) {
        if (cur === this) return true;
      }
      return false;
    }
  }

  class FakeElement extends FakeNode {
    constructor(tagName, ownerDocument, ns = "http://www.w3.org/1999/xhtml") {
      super(1, tagName.toUpperCase(), ownerDocument);
      this.tagName = tagName.toUpperCase();
      this.namespaceURI = ns;
      this.attributes = new Map();
      this.dataset = {};
      this.style = { setProperty(k, v) { this[k] = String(v); }, removeProperty(k) { delete this[k]; } };
      this.value = "";
      this.disabled = false;
      this.inert = false;
    }
    get id() { return this.attributes.get("id") ?? ""; }
    set id(v) { this.attributes.set("id", String(v ?? "")); }
    get name() { return this.attributes.get("name") ?? ""; }
    set name(v) { this.attributes.set("name", String(v ?? "")); }
    get className() { return this.attributes.get("class") ?? ""; }
    set className(v) { this.attributes.set("class", String(v ?? "")); }
    setAttribute(name, val) {
      this.attributes.set(name, String(val));
      if (name === "disabled") this.disabled = true;
      if (name.startsWith("data-")) {
        this.dataset[name.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = String(val);
      }
    }
    removeAttribute(name) {
      this.attributes.delete(name);
      if (name === "disabled") this.disabled = false;
    }
    getAttribute(name) { return this.attributes.get(name) ?? null; }
    hasAttribute(name) { return this.attributes.has(name); }
    addEventListener() {}
    removeEventListener() {}
    scrollIntoView() {}
    focus() { if (this.ownerDocument) this.ownerDocument.activeElement = this; }
    getBoundingClientRect() { return { top: 40, left: 40, bottom: 440, right: 640, width: 600, height: 400 }; }
    findAll(pred) {
      const out = [];
      const walk = (n) => {
        for (const c of n.childNodes) {
          if (c instanceof FakeElement) { if (pred(c)) out.push(c); walk(c); }
        }
      };
      walk(this);
      return out;
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null; }
    querySelectorAll(sel) {
      const s = sel.trim();
      const attrEq = /^\[([^=\]]+)=['"]?([^'"\]]+)['"]?\]$/.exec(s);
      if (attrEq) return this.findAll((el) => el.getAttribute(attrEq[1]) === attrEq[2]);
      if (s.startsWith(".")) return this.findAll((el) => el.className.split(/\s+/).includes(s.slice(1)));
      return [];
    }
  }

  class FakeInputElement extends FakeElement {}
  class FakeIFrameElement extends FakeElement {}

  class FakeDocument extends FakeNode {
    constructor() {
      super(9, "#document", null);
      this.documentElement = new FakeElement("html", this);
      this.body = new FakeElement("body", this);
      this.documentElement.appendChild(this.body);
      this.appendChild(this.documentElement);
      this.activeElement = this.body;
    }
    createElement(tag) {
      return tag.toLowerCase() === "input" ? new FakeInputElement(tag, this) : new FakeElement(tag, this);
    }
    createElementNS(ns, tag) { return new FakeElement(tag, this, ns); }
    createTextNode(text) { return new FakeNode(3, "#text", this, String(text)); }
    createComment(text) { return new FakeNode(8, "#comment", this, String(text)); }
    addEventListener() {}
    removeEventListener() {}
    getElementById(id) { return this.documentElement.findAll((el) => el.id === id)[0] ?? null; }
    querySelector(sel) { return this.documentElement.querySelector(sel); }
    querySelectorAll(sel) { return this.documentElement.querySelectorAll(sel); }
  }

  const document = new FakeDocument();
  const win = {
    document,
    Node: FakeNode,
    Element: FakeElement,
    HTMLElement: FakeElement,
    HTMLInputElement: FakeInputElement,
    HTMLIFrameElement: FakeIFrameElement,
    matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
    addEventListener() {},
    removeEventListener() {},
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    requestAnimationFrame: (cb) => { cb(0); return 1; },
    cancelAnimationFrame() {},
  };
  document.defaultView = win;
  g.window = win;
  g.document = document;
  g.Node = FakeNode;
  g.Element = FakeElement;
  g.HTMLElement = FakeElement;
  g.HTMLInputElement = FakeInputElement;
  g.HTMLIFrameElement = FakeIFrameElement;
  g.IS_REACT_ACT_ENVIRONMENT = true;
  g.requestAnimationFrame = win.requestAnimationFrame;
  g.cancelAnimationFrame = win.cancelAnimationFrame;

  t.after(() => {
    for (const k of keys) {
      if (saved.has(k)) g[k] = saved.get(k);
      else delete g[k];
    }
  });
  return { document };
}

function reactProps(el) {
  const key = Object.keys(el).find((k) => k.startsWith("__reactProps$"));
  return key ? el[key] ?? {} : {};
}

function setInput(el, value) {
  el.value = value;
  const props = reactProps(el);
  if (typeof props.onChange === "function") {
    props.onChange({ target: el, currentTarget: el });
  }
}

function pasteInput(el, text) {
  let prevented = false;
  const props = reactProps(el);
  if (typeof props.onPaste === "function") {
    props.onPaste({
      target: el,
      currentTarget: el,
      clipboardData: { getData: (type) => (type === "text" || type === "text/plain" ? text : "") },
      preventDefault() { prevented = true; },
      stopPropagation() {},
    });
  }
  return prevented;
}

function click(el) {
  const props = reactProps(el);
  if (typeof props.onClick === "function") {
    props.onClick({ target: el, currentTarget: el, button: 0, preventDefault() {}, stopPropagation() {} });
  }
}

async function flush() {
  for (let i = 0; i < 6; i++) await Promise.resolve();
}

test("F-12 (library-of-ai): pasting target path without pressing Enter submits target after inspectTargets, and handles error/blank/existing anti-cases", async (t) => {
  const tmpRoot = await mkdtemp(join(tmpdir(), "lib-f12-"));
  const realDir = await realpath(tmpRoot);
  t.after(() => rm(tmpRoot, { recursive: true, force: true }));

  const outfile = join(tmpRoot, "bundle.cjs");
  const require = createRequire(import.meta.url);
  const reactRoot = dirname(require.resolve("react/package.json"));
  const reactDomRoot = dirname(require.resolve("react-dom/package.json"));
  await build({
    bundle: true,
    format: "cjs",
    platform: "node",
    outfile,
    jsx: "automatic",
    logLevel: "silent",
    alias: { react: reactRoot, "react-dom": reactDomRoot },
    define: { "process.env.NODE_ENV": '"development"' },
    stdin: {
      resolveDir: fileURLToPath(new URL(".", import.meta.url)),
      loader: "tsx",
      contents: `
        import React, { act } from "react";
        import { createRoot } from "react-dom/client";
        import { PaperToastProvider, UiBridgeProvider } from "@hikoo-core/ai-weaver-ui/react";
        import { WorkspaceCreatePane } from "../src/components/WorkspaceCreatePane.tsx";
        export { React, act, createRoot, PaperToastProvider, UiBridgeProvider, WorkspaceCreatePane };
      `,
    },
  });

  const OrigMessageChannel = globalThis.MessageChannel;
  const channels = [];
  globalThis.MessageChannel = class extends OrigMessageChannel {
    constructor() { super(); channels.push(this); }
  };
  t.after(() => {
    for (const ch of channels) { ch.port1.close(); ch.port2.close(); }
    globalThis.MessageChannel = OrigMessageChannel;
  });

  const { React, act, createRoot, PaperToastProvider, UiBridgeProvider, WorkspaceCreatePane } = require(outfile);
  const { document } = installMinimalDom(t);

  async function renderPane(calls, { onInspect } = {}) {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const bridge = {
      pluginId: "hikoo.library-of-ai",
      homeDir: realDir,
      platform: process.platform,
      getPreferences: async () => ({ locale: "zh-CN", theme: "day", density: "compact", motion: "reduced", sound: false }),
      onPreferencesChange: () => () => {},
      onEvent: () => () => {},
      invoke: async (method, params) => {
        calls.push({ method, params });
        if (method === "workspaces.inspectTargets") {
          if (onInspect) await onInspect(params);
          const paths = params.paths ?? [];
          if (paths.some((p) => p.includes("missing-repo"))) {
            return {
              normalizedTargets: [],
              warnings: [],
              errors: [{ sourcePath: paths[0], code: "TARGET_NOT_FOUND", message: "目标目录不存在。" }],
            };
          }
          return {
            normalizedTargets: paths.map((p) => ({
              sourcePath: p,
              suggestedName: "real-repo",
              isGitRepo: true,
              relation: "standalone",
            })),
            warnings: [],
            errors: [],
          };
        }
        if (method === "workspaces.create") {
          return { id: "ws-created", rootPath: join(realDir, "ws-created") };
        }
        if (method === "workspaces.registerExisting") {
          return { id: "ws-existing", rootPath: params.rootPath };
        }
        return {};
      },
    };
    const createdMetas = [];
    const root = createRoot(container);
    await act(async () => {
      root.render(
        React.createElement(
          UiBridgeProvider,
          { bridge, scrollbars: "native" },
          React.createElement(
            PaperToastProvider,
            null,
            React.createElement(WorkspaceCreatePane, {
              existingWorkspaceIds: new Set(),
              existingRootPaths: [],
              allUserTags: [],
              onCancel: () => {},
              onDirtyChange: () => {},
              onPreviewChange: () => {},
              onCreated: (meta) => { createdMetas.push(meta); },
            }),
          ),
        ),
      );
      await flush();
    });
    return {
      container,
      createdMetas,
      unmount: async () => {
        await act(async () => { root.unmount(); });
        document.body.removeChild(container);
      },
    };
  }

  // Case 1 (Original bug): Paste real path without pressing Enter, enter name, click "创建工作区"
  {
    const calls = [];
    const pane = await renderPane(calls);
    try {
      const targetInput = pane.container.findAll((el) => el.className.includes("sp-wstargets-add-input"))[0];
      const nameInput = pane.container.findAll((el) => el.tagName === "INPUT" && el.name === "name")[0];
      assert.ok(targetInput && nameInput);

      await act(async () => {
        const prevented = pasteInput(targetInput, `"${realDir}"`);
        assert.equal(prevented, true);
      });
      await act(async () => { setInput(nameInput, "Alpha Workspace"); });

      const saveBtn = pane.container.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("创建工作区"))[0];
      assert.ok(saveBtn);
      await act(async () => {
        click(saveBtn);
        await flush();
      });

      const inspectCalls = calls.filter((c) => c.method === "workspaces.inspectTargets");
      const createCalls = calls.filter((c) => c.method === "workspaces.create");
      assert.equal(inspectCalls.length, 1, "must inspect pasted target exactly once (no concurrent duplicate RPC)");
      assert.equal(createCalls.length, 1, "must call workspaces.create once");
      assert.deepEqual(createCalls[0].params.targets, [{ sourcePath: realDir }]);
      assert.equal(createCalls[0].params.targetMode, "isolated-copy");
      assert.equal(createCalls[0].params.repos, undefined, "must NOT silently create repos: [] blank workspace");
    } finally {
      await pane.unmount();
    }
  }

  // Anti-case 1: Paste nonexistent path -> inspectTargets reports error -> blocks workspaces.create and keeps path in list
  {
    const calls = [];
    const pane = await renderPane(calls);
    try {
      const targetInput = pane.container.findAll((el) => el.className.includes("sp-wstargets-add-input"))[0];
      const nameInput = pane.container.findAll((el) => el.tagName === "INPUT" && el.name === "name")[0];
      const missingPath = join(realDir, "missing-repo");
      await act(async () => { pasteInput(targetInput, missingPath); });
      await act(async () => { setInput(nameInput, "Broken Workspace"); });
      const saveBtn = pane.container.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("创建工作区"))[0];
      await act(async () => {
        click(saveBtn);
        await flush();
      });
      assert.equal(calls.filter((c) => c.method === "workspaces.create").length, 0, "inspect error must block workspaces.create");
      const rows = pane.container.findAll((el) => el.hasAttribute("data-ws-target-row"));
      assert.equal(rows.length, 1, "failed target path must remain in list so user can inspect and fix it");
    } finally {
      await pane.unmount();
    }
  }

  // Anti-case 2: Blank target input creates blank managed workspace (repos: [])
  {
    const calls = [];
    const pane = await renderPane(calls);
    try {
      const nameInput = pane.container.findAll((el) => el.tagName === "INPUT" && el.name === "name")[0];
      await act(async () => { setInput(nameInput, "Blank Managed"); });
      const saveBtn = pane.container.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("创建工作区"))[0];
      await act(async () => {
        click(saveBtn);
        await flush();
      });
      const createCalls = calls.filter((c) => c.method === "workspaces.create");
      assert.equal(createCalls.length, 1);
      assert.deepEqual(createCalls[0].params.repos, []);
    } finally {
      await pane.unmount();
    }
  }

  // Anti-case 3: Typed unadded path in "new" mode must NOT block submitting in "existing" mode
  {
    const calls = [];
    const pane = await renderPane(calls);
    try {
      const targetInput = pane.container.findAll((el) => el.className.includes("sp-wstargets-add-input"))[0];
      await act(async () => { setInput(targetInput, "relative/unadded"); });
      const existingModeBtn = pane.container.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("登记已有目录"))[0];
      assert.ok(existingModeBtn);
      await act(async () => { click(existingModeBtn); });
      const existingInput = pane.container.findAll((el) => el.tagName === "INPUT" && el.name === "existingRootPath")[0];
      assert.ok(existingInput);
      await act(async () => { setInput(existingInput, realDir); });
      const registerBtn = pane.container.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("登记工作区"))[0];
      assert.ok(registerBtn);
      await act(async () => {
        click(registerBtn);
        await flush();
      });
      const regCalls = calls.filter((c) => c.method === "workspaces.registerExisting");
      assert.equal(regCalls.length, 1);
      assert.equal(regCalls[0].params.rootPath, realDir);
    } finally {
      await pane.unmount();
    }
  }

  // Case B12: Paste valid path without filling name -> derivedName allows direct creation; manual clear still blocks
  {
    const calls = [];
    const pane = await renderPane(calls);
    try {
      const targetInput = pane.container.findAll((el) => el.className.includes("sp-wstargets-add-input"))[0];
      assert.ok(targetInput);
      await act(async () => { pasteInput(targetInput, realDir); });
      const saveBtn = pane.container.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("创建工作区"))[0];
      assert.ok(saveBtn);
      await act(async () => {
        click(saveBtn);
        await flush();
      });
      const inspectCalls = calls.filter((c) => c.method === "workspaces.inspectTargets");
      const createCalls = calls.filter((c) => c.method === "workspaces.create");
      assert.equal(inspectCalls.length, 1, "B12 must inspect once when creating with derived name");
      assert.equal(createCalls.length, 1, "B12 must allow creating directly using derivedName when name was not edited");
      assert.ok(createCalls[0].params.name && createCalls[0].params.name.length > 0, "derived name must be non-empty");
    } finally {
      await pane.unmount();
    }
  }

  // Anti-case B12: User manually types then clears name -> must still block creation with empty name
  {
    const calls = [];
    const pane = await renderPane(calls);
    try {
      const targetInput = pane.container.findAll((el) => el.className.includes("sp-wstargets-add-input"))[0];
      const nameInput = pane.container.findAll((el) => el.tagName === "INPUT" && el.name === "name")[0];
      assert.ok(targetInput && nameInput);
      await act(async () => { pasteInput(targetInput, realDir); });
      await act(async () => { setInput(nameInput, "Custom Name"); });
      await act(async () => { setInput(nameInput, ""); });
      const saveBtn = pane.container.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("创建工作区"))[0];
      await act(async () => {
        click(saveBtn);
        await flush();
      });
      assert.equal(calls.filter((c) => c.method === "workspaces.create").length, 0, "manually cleared name must block creation");
    } finally {
      await pane.unmount();
    }
  }

  // Case B11: While inspectTargets is in flight, mode switch button must be disabled and stale request after unmount must not create
  {
    const calls = [];
    let releaseInspect;
    const inspectHold = new Promise((resolve) => { releaseInspect = resolve; });
    const pane = await renderPane(calls, {
      onInspect: async () => { await inspectHold; },
    });
    try {
      const targetInput = pane.container.findAll((el) => el.className.includes("sp-wstargets-add-input"))[0];
      const nameInput = pane.container.findAll((el) => el.tagName === "INPUT" && el.name === "name")[0];
      await act(async () => { pasteInput(targetInput, realDir); });
      await act(async () => { setInput(nameInput, "InFlight Workspace"); });
      const saveBtn = pane.container.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("创建工作区"))[0];
      await act(async () => {
        click(saveBtn);
        await Promise.resolve();
      });
      const existingModeBtn = pane.container.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("登记已有目录"))[0];
      assert.ok(existingModeBtn, "mode toggle button must exist");
      assert.equal(existingModeBtn.disabled, true, "B11: mode switch button must be disabled while inspectTargets is in flight");
      await pane.unmount();
      releaseInspect();
      await flush();
      assert.equal(calls.filter((c) => c.method === "workspaces.create").length, 0, "B11: stale in-flight inspect must not call workspaces.create after unmount");
      assert.equal(pane.createdMetas.length, 0, "B11: stale in-flight inspect must not trigger onCreated");
    } finally {
      releaseInspect?.();
    }
  }

  // F-03: removing last in-place target must atomically reset targetMode to isolated-copy and preserve storageParentDir
  {
    const dirA = join(realDir, "repo-a");
    const dirB = join(realDir, "repo-b");
    const customStorage = join(realDir, "custom-storage");
    const calls = [];
    const container = document.createElement("div");
    document.body.appendChild(container);
    const bridge = {
      pluginId: "hikoo.library-of-ai",
      homeDir: realDir,
      platform: process.platform,
      getPreferences: async () => ({ locale: "zh-CN", theme: "day", density: "compact", motion: "reduced", sound: false }),
      onPreferencesChange: () => () => {},
      onEvent: () => () => {},
      chooseDirectory: async () => customStorage,
      invoke: async (method, params) => {
        calls.push({ method, params });
        if (method === "workspaces.inspectTargets") {
          return {
            normalizedTargets: (params.paths ?? []).map((p) => ({
              sourcePath: p,
              suggestedName: p.split("/").pop() || "repo",
              isGitRepo: true,
              relation: "standalone",
            })),
            warnings: [],
            errors: [],
          };
        }
        if (method === "workspaces.create") {
          return { id: "ws-f03", rootPath: join(customStorage, "ws-f03") };
        }
        return {};
      },
    };
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          React.createElement(
            UiBridgeProvider,
            { bridge, scrollbars: "native" },
            React.createElement(
              PaperToastProvider,
              null,
              React.createElement(WorkspaceCreatePane, {
                existingWorkspaceIds: new Set(),
                existingRootPaths: [],
                allUserTags: [],
                onCancel: () => {},
                onDirtyChange: () => {},
                onPreviewChange: () => {},
                onCreated: () => {},
              }),
            ),
          ),
        );
        await flush();
      });

      // Set custom storageParentDir, add dirA, switch to in-place, remove dirA, then paste dirB without Enter and submit
      const changeStorageBtn = container.findAll((el) => el.getAttribute("data-action") === "change-workspace-storage")[0];
      assert.ok(changeStorageBtn);
      await act(async () => {
        click(changeStorageBtn);
        await flush();
      });
      const targetInput = container.findAll((el) => el.className.includes("sp-wstargets-add-input"))[0];
      const addBtn = container.findAll((el) => el.getAttribute("data-action") === "add-workspace-target")[0];
      await act(async () => { setInput(targetInput, dirA); });
      await act(async () => {
        click(addBtn);
        await flush();
      });
      const inPlaceBtn = container.findAll((el) => el.getAttribute("data-ws-target-mode") === "in-place")[0];
      assert.ok(inPlaceBtn);
      await act(async () => {
        click(inPlaceBtn);
        await flush();
      });
      const removeBtn = container.findAll((el) => el.className.includes("sp-wstargets-remove"))[0];
      assert.ok(removeBtn);
      await act(async () => {
        click(removeBtn);
        await flush();
      });

      // Paste dirB without pressing Enter and submit directly -> must use isolated-copy + preserved customStorage
      await act(async () => { pasteInput(targetInput, dirB); });
      const nameInput = container.findAll((el) => el.tagName === "INPUT" && el.name === "name")[0];
      await act(async () => { setInput(nameInput, "Repo B Clean"); });
      const saveBtn = container.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("创建工作区"))[0];
      await act(async () => {
        click(saveBtn);
        await flush();
      });

      const inspectCalls = calls.filter((c) => c.method === "workspaces.inspectTargets");
      const createCalls = calls.filter((c) => c.method === "workspaces.create");
      assert.equal(inspectCalls.at(-1)?.params.mode, "isolated-copy");
      assert.equal(inspectCalls.at(-1)?.params.storageParentDir, customStorage);
      assert.equal(createCalls.length, 1);
      assert.equal(createCalls[0].params.targetMode, "isolated-copy");
      assert.equal(createCalls[0].params.storageParentDir, customStorage);
      assert.deepEqual(createCalls[0].params.targets, [{ sourcePath: dirB }]);
    } finally {
      await act(async () => { root.unmount(); });
      document.body.removeChild(container);
    }

    // Regression: explicitly adding dirB and choosing in-place still submits in-place without storageParentDir
    const calls2 = [];
    const container2 = document.createElement("div");
    document.body.appendChild(container2);
    const bridge2 = {
      ...bridge,
      invoke: async (method, params) => {
        calls2.push({ method, params });
        if (method === "workspaces.inspectTargets") {
          return {
            normalizedTargets: (params.paths ?? []).map((p) => ({
              sourcePath: p,
              suggestedName: p.split("/").pop() || "repo",
              isGitRepo: true,
              relation: "standalone",
            })),
            warnings: [],
            errors: [],
          };
        }
        if (method === "workspaces.create") {
          return { id: "ws-f03-inplace", rootPath: dirB };
        }
        return {};
      },
    };
    const root2 = createRoot(container2);
    try {
      await act(async () => {
        root2.render(
          React.createElement(
            UiBridgeProvider,
            { bridge: bridge2, scrollbars: "native" },
            React.createElement(
              PaperToastProvider,
              null,
              React.createElement(WorkspaceCreatePane, {
                existingWorkspaceIds: new Set(),
                existingRootPaths: [],
                allUserTags: [],
                onCancel: () => {},
                onDirtyChange: () => {},
                onPreviewChange: () => {},
                onCreated: () => {},
              }),
            ),
          ),
        );
        await flush();
      });
      const targetInput2 = container2.findAll((el) => el.className.includes("sp-wstargets-add-input"))[0];
      const addBtn2 = container2.findAll((el) => el.getAttribute("data-action") === "add-workspace-target")[0];
      await act(async () => { setInput(targetInput2, dirB); });
      await act(async () => {
        click(addBtn2);
        await flush();
      });
      const inPlaceBtn2 = container2.findAll((el) => el.getAttribute("data-ws-target-mode") === "in-place")[0];
      await act(async () => {
        click(inPlaceBtn2);
        await flush();
      });
      const nameInput2 = container2.findAll((el) => el.tagName === "INPUT" && el.name === "name")[0];
      await act(async () => { setInput(nameInput2, "Repo B InPlace"); });
      const saveBtn2 = container2.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("创建工作区"))[0];
      await act(async () => {
        click(saveBtn2);
        await flush();
      });
      const createCalls2 = calls2.filter((c) => c.method === "workspaces.create");
      assert.equal(createCalls2.length, 1);
      assert.equal(createCalls2[0].params.targetMode, "in-place");
      assert.equal(createCalls2[0].params.storageParentDir, undefined);
      assert.deepEqual(createCalls2[0].params.targets, [{ sourcePath: dirB }]);
    } finally {
      await act(async () => { root2.unmount(); });
      document.body.removeChild(container2);
    }
  }
});
