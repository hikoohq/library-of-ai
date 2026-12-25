import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

function installFakeDom(t) {
  const g = globalThis;
  const saved = new Map();
  const keys = [
    "window", "document", "Node", "Element", "HTMLElement", "HTMLInputElement",
    "HTMLTextAreaElement", "HTMLIFrameElement", "SVGElement", "IS_REACT_ACT_ENVIRONMENT",
    "requestAnimationFrame", "cancelAnimationFrame", "localStorage",
  ];
  for (const k of keys) if (k in g) saved.set(k, g[k]);

  const animateCalls = [];
  const storage = new Map();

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
      const idx = this.parentNode.childNodes.indexOf(this);
      return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
    }
    get previousSibling() {
      if (!this.parentNode) return null;
      const idx = this.parentNode.childNodes.indexOf(this);
      return idx > 0 ? this.parentNode.childNodes[idx - 1] ?? null : null;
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
      let cur = other;
      while (cur) { if (cur === this) return true; cur = cur.parentNode; }
      return false;
    }
  }

  class FakeElement extends FakeNode {
    constructor(tagName, ownerDocument, namespaceURI) {
      super(1, tagName.toUpperCase(), ownerDocument);
      this.tagName = tagName.toUpperCase();
      this.namespaceURI = namespaceURI || "http://www.w3.org/1999/xhtml";
      this.attributes = new Map();
      this.style = {
        setProperty(k, v) { this[k] = String(v); },
        removeProperty(k) { delete this[k]; },
      };
      this.dataset = {};
      this._value = "";
      this.checked = false;
      this.disabled = false;
      this.inert = false;
      this.tabIndex = 0;
      this.scrollTop = 0;
      this._listeners = new Map();
    }
    get value() { return this._value; }
    set value(v) { this._value = String(v ?? ""); }
    get children() { return this.childNodes.filter((n) => n instanceof FakeElement); }
    get isConnected() {
      let cur = this;
      while (cur) { if (cur === this.ownerDocument) return true; cur = cur.parentNode; }
      return false;
    }
    get id() { return this.attributes.get("id") ?? ""; }
    set id(v) { this.attributes.set("id", String(v)); }
    get className() { return this.attributes.get("class") ?? ""; }
    set className(v) { this.attributes.set("class", String(v)); }
    get classList() {
      const read = () => new Set((this.attributes.get("class") ?? "").split(/\s+/).filter(Boolean));
      const write = (s) => { if (!s.size) this.attributes.delete("class"); else this.attributes.set("class", [...s].join(" ")); };
      return {
        contains: (n) => read().has(n),
        add: (...ns) => { const s = read(); ns.forEach((n) => n && s.add(n)); write(s); },
        remove: (...ns) => { const s = read(); ns.forEach((n) => n && s.delete(n)); write(s); },
      };
    }
    setAttribute(name, val) {
      this.attributes.set(name, String(val));
      if (name === "disabled") this.disabled = true;
      if (name === "inert") this.inert = true;
      if (name === "hidden") this.hidden = true;
      if (name.startsWith("data-")) {
        const camel = name.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        this.dataset[camel] = String(val);
      }
    }
    removeAttribute(name) {
      this.attributes.delete(name);
      if (name === "disabled") this.disabled = false;
      if (name === "inert") this.inert = false;
      if (name === "hidden") this.hidden = false;
      if (name.startsWith("data-")) {
        const camel = name.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        delete this.dataset[camel];
      }
    }
    getAttribute(name) { return this.attributes.get(name) ?? null; }
    hasAttribute(name) {
      if (name === "inert") return Boolean(this.inert) || this.attributes.has(name);
      if (name === "hidden") return Boolean(this.hidden) || this.attributes.has(name);
      return this.attributes.has(name);
    }
    matches(selector) {
      return selector.split(",").some((raw) => {
        const part = raw.trim();
        if (!part) return false;
        const clsAttr = /^\.([A-Za-z0-9_-]+)\[([^\]]+)\]$/.exec(part);
        if (clsAttr) return this.classList.contains(clsAttr[1]) && this.hasAttribute(clsAttr[2]);
        const attrEq = /^\[([^=\]]+)=['"]?([^'"\]]+)['"]?\]$/.exec(part);
        if (attrEq) return this.getAttribute(attrEq[1]) === attrEq[2];
        const attrOnly = /^\[([^\]]+)\]$/.exec(part);
        if (attrOnly) return this.hasAttribute(attrOnly[1]);
        if (part.startsWith(".")) return this.classList.contains(part.slice(1));
        return this.tagName === part.toUpperCase();
      });
    }
    closest(selector) {
      let cur = this;
      while (cur instanceof FakeElement) {
        if (cur.matches(selector)) return cur;
        cur = cur.parentNode;
      }
      return null;
    }
    addEventListener(type, fn) {
      let s = this._listeners.get(type);
      if (!s) { s = new Set(); this._listeners.set(type, s); }
      s.add(fn);
    }
    removeEventListener(type, fn) { this._listeners.get(type)?.delete(fn); }
    dispatchEvent(ev) {
      const type = String(ev.type ?? "");
      const target = ev.target ?? this;
      const enriched = {
        bubbles: true, cancelable: true, defaultPrevented: false,
        preventDefault() { this.defaultPrevented = true; },
        stopPropagation() {}, stopImmediatePropagation() {},
        ...ev, target, currentTarget: this,
      };
      for (const fn of [...(this._listeners.get(type) ?? [])]) fn(enriched);
      if (enriched.bubbles && this.parentNode instanceof FakeElement) this.parentNode.dispatchEvent(enriched);
      else if (enriched.bubbles && this.ownerDocument) this.ownerDocument.dispatchEvent(enriched);
      return !enriched.defaultPrevented;
    }
    focus() { if (this.ownerDocument) this.ownerDocument.activeElement = this; }
    blur() {}
    scrollIntoView() {}
    getBoundingClientRect() {
      if (this.classList.contains("sld-list-panel")) {
        return { top: 40, left: 10, bottom: 540, right: 330, width: 320, height: 500 };
      }
      if (this.classList.contains("paper-cardlist-cell")) {
        return { top: 120, left: 20, bottom: 176, right: 320, width: 300, height: 56 };
      }
      if (this.classList.contains("library-create-shell")) {
        return { top: 80, left: 360, bottom: 520, right: 960, width: 600, height: 440 };
      }
      return { top: 0, left: 0, bottom: 40, right: 200, width: 200, height: 40 };
    }
    animate(keyframes, options) {
      let resolve;
      const finished = new Promise((res) => { resolve = res; });
      const entry = { el: this, keyframes, options, resolve, cancelled: false };
      animateCalls.push(entry);
      return { finished, cancel: () => { entry.cancelled = true; } };
    }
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
    querySelectorAll(sel) { return this.findAll((el) => el.matches(sel)); }
    querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null; }
  }

  class FakeDocument extends FakeNode {
    constructor() {
      super(9, "#document", null);
      this.documentElement = new FakeElement("html", this);
      this.body = new FakeElement("body", this);
      this.documentElement.appendChild(this.body);
      this.appendChild(this.documentElement);
      this.activeElement = this.body;
      this.defaultView = null;
      this._listeners = new Map();
    }
    createElement(tag) { return new FakeElement(tag, this); }
    createElementNS(ns, tag) { return new FakeElement(tag, this, ns); }
    createTextNode(text) { return new FakeNode(3, "#text", this, String(text)); }
    createComment(text) { return new FakeNode(8, "#comment", this, String(text)); }
    addEventListener(type, fn) {
      let s = this._listeners.get(type);
      if (!s) { s = new Set(); this._listeners.set(type, s); }
      s.add(fn);
    }
    removeEventListener(type, fn) { this._listeners.get(type)?.delete(fn); }
    dispatchEvent(ev) {
      for (const fn of [...(this._listeners.get(String(ev.type ?? "")) ?? [])]) fn(ev);
      return true;
    }
    querySelector(sel) { return this.documentElement.querySelector(sel); }
    querySelectorAll(sel) { return this.documentElement.querySelectorAll(sel); }
  }

  class FakeIFrameElement extends FakeElement {}
  const document = new FakeDocument();
  const localStorage = {
    getItem: (k) => storage.get(k) ?? null,
    setItem: (k, v) => { storage.set(k, String(v)); },
    removeItem: (k) => { storage.delete(k); },
    clear: () => { storage.clear(); },
  };
  const win = {
    document,
    innerWidth: 1280,
    innerHeight: 800,
    localStorage,
    Node: FakeNode,
    Element: FakeElement,
    HTMLElement: FakeElement,
    HTMLInputElement: FakeElement,
    HTMLTextAreaElement: FakeElement,
    HTMLIFrameElement: FakeIFrameElement,
    SVGElement: FakeElement,
    addEventListener: () => {},
    removeEventListener: () => {},
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
    getComputedStyle: () => ({ getPropertyValue: () => "" }),
    requestAnimationFrame: (cb) => setTimeout(cb, 0),
    cancelAnimationFrame: (id) => clearTimeout(id),
    setTimeout,
    clearTimeout,
  };
  document.defaultView = win;

  g.window = win;
  g.document = document;
  g.Node = FakeNode;
  g.Element = FakeElement;
  g.HTMLElement = FakeElement;
  g.HTMLInputElement = FakeElement;
  g.HTMLTextAreaElement = FakeElement;
  g.HTMLIFrameElement = FakeIFrameElement;
  g.SVGElement = FakeElement;
  g.localStorage = localStorage;
  g.IS_REACT_ACT_ENVIRONMENT = true;
  g.requestAnimationFrame = win.requestAnimationFrame;
  g.cancelAnimationFrame = win.cancelAnimationFrame;

  t.after(() => {
    for (const k of keys) {
      if (saved.has(k)) g[k] = saved.get(k);
      else delete g[k];
    }
  });

  return { document, animateCalls };
}

function reactProps(el) {
  const key = Object.keys(el).find((k) => k.startsWith("__reactProps$"));
  return key ? el[key] : {};
}

test("WorkspacesTab clears workspacesDirtyRef on parent-before-child unmount and animates Beat-3 FLIP ghost on create", async (t) => {
  const tmp = await mkdtemp(join(tmpdir(), "library-draft-motion-reg-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const outfile = join(tmp, "bundle.cjs");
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
        import { WorkspacesTab } from "../src/components/WorkspacesTab.tsx";
        export { React, act, createRoot, PaperToastProvider, UiBridgeProvider, WorkspacesTab };
      `,
    },
  });

  const OrigMessageChannel = globalThis.MessageChannel;
  const openChannels = [];
  globalThis.MessageChannel = class TrackedMessageChannel extends OrigMessageChannel {
    constructor() { super(); openChannels.push(this); }
  };
  t.after(() => {
    for (const ch of openChannels) { ch.port1.close(); ch.port2.close(); }
    globalThis.MessageChannel = OrigMessageChannel;
  });

  const { document, animateCalls } = installFakeDom(t);
  const { React, act, createRoot, PaperToastProvider, UiBridgeProvider, WorkspacesTab } = require(outfile);

  const workspacesDirty = { dirty: false, label: "" };
  const bridge = {
    platform: "darwin",
    homeDir: "/Users/tester",
    invoke: async (method) => {
      if (method === "workspaces.create") {
        return {
          id: "ws-flip-1",
          rootPath: "/Users/tester/hikoo-workspaces/ws-flip-1",
        };
      }
      return {};
    },
    onEvent: () => () => undefined,
    getPreferences: async () => ({ locale: "zh-CN", theme: "day", density: "compact", motion: "system" }),
    setPreferences: async (p) => p,
    onPreferencesChange: () => () => undefined,
  };

  const renderTab = (root, props = {}) =>
    root.render(
      React.createElement(
        UiBridgeProvider,
        { bridge, scrollbars: "native" },
        React.createElement(
          PaperToastProvider,
          null,
          React.createElement(WorkspacesTab, {
            entries: [],
            selected: "",
            embedded: false,
            revealSeq: 0,
            createRequestSeq: 0,
            discardSignal: 0,
            onDirtyChange: (dirty, label) => {
              workspacesDirty.dirty = dirty;
              workspacesDirty.label = label;
            },
            onRequestConfirm: () => {},
            onSelect: () => {},
            onCreatedWorkspace: async () => {},
            onToggleArchive: () => {},
            onNavigateGroup: () => {},
            onNavigateChat: () => {},
            onNavigateResumeSeat: () => {},
            onResumedWorkbench: () => {},
            onSaved: () => {},
            onRefreshSelected: () => {},
            onUnregister: () => {},
            onLaunchWorkspace: () => {},
            onLaunchWorktree: () => {},
            onRemoveWorktree: () => {},
            onBranch: () => {},
            onWorktree: () => {},
            onClone: () => {},
            onExported: () => {},
            onCleaned: () => {},
            onStatus: () => {},
            ...props,
          }),
        ),
      ),
    );

  // Case 1: Parent-before-child unmount while WorkspaceCreatePane is dirty must clear workspacesDirtyRef
  const container1 = document.createElement("div");
  document.body.appendChild(container1);
  const root1 = createRoot(container1);

  await act(async () => { renderTab(root1, { createRequestSeq: 0 }); });
  await act(async () => { renderTab(root1, { createRequestSeq: 1 }); });

  const nameInput = container1.findAll((el) => el.tagName === "INPUT" && (el.name === "name" || el.getAttribute("name") === "name"))[0];
  assert.ok(nameInput, "expected WorkspaceCreatePane name input");
  await act(async () => {
    nameInput.value = "Draft Unmount WS";
    reactProps(nameInput).onChange({ target: nameInput, currentTarget: nameInput });
  });
  assert.equal(workspacesDirty.dirty, true, "editing WorkspaceCreatePane must mark workspace tab dirty");

  await act(async () => { root1.unmount(); });
  assert.equal(
    workspacesDirty.dirty,
    false,
    "parent-before-child unmount of WorkspacesTab must clear workspacesDirtyRef (must not leave stale dirty=true)",
  );

  // Case 2: Beat-3 FLIP ghost animates when creating new Workspace
  const container2 = document.createElement("div");
  document.body.appendChild(container2);
  const root2 = createRoot(container2);
  let entriesState = [];
  let selectedState = "";

  const rerenderCase2 = async (extra = {}) => {
    await act(async () => {
      renderTab(root2, {
        entries: entriesState,
        selected: selectedState,
        onCreatedWorkspace: async (id, title) => {
          entriesState = [{
            id,
            name: title,
            rootPath: `/Users/tester/hikoo-workspaces/${id}`,
            cowPolicy: "auto",
            repoCount: 0,
            worktreeCount: 0,
            activeSessionCount: 0,
          }];
          selectedState = id;
          renderTab(root2, {
            entries: entriesState,
            selected: selectedState,
            createRequestSeq: 1,
          });
        },
        ...extra,
      });
    });
  };

  try {
    await rerenderCase2({ createRequestSeq: 0 });
    await rerenderCase2({ createRequestSeq: 1 });

    const wsNameInput = container2.findAll((el) => el.tagName === "INPUT" && (el.name === "name" || el.getAttribute("name") === "name"))[0];
    assert.ok(wsNameInput, "expected WorkspaceCreatePane name input for save test");
    await act(async () => {
      wsNameInput.value = "Flipped WS";
      reactProps(wsNameInput).onChange({ target: wsNameInput, currentTarget: wsNameInput });
    });

    const saveBtn = container2.findAll((el) => el.tagName === "BUTTON" && el.getAttribute("data-action") === "page-save")[0];
    assert.ok(saveBtn, "expected PageSaveBar save button");
    await act(async () => {
      reactProps(saveBtn).onClick({ preventDefault: () => {}, stopPropagation: () => {} });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    const ghostAnim = animateCalls.find((c) => c.options?.duration === 300 && c.keyframes?.[0]?.opacity === 0.96);
    assert.ok(ghostAnim, "saving WorkspaceCreatePane must launch Beat-3 FLIP WAAPI animation (300ms, opacity 0.96 -> 0.14)");
    assert.ok(ghostAnim.el.className.includes("paper-flip-ghost"), "ghost must use shared .paper-flip-ghost class");
    assert.equal(ghostAnim.keyframes[1]?.opacity, 0.14);
    assert.equal(ghostAnim.options?.easing, "cubic-bezier(0.23, 1, 0.32, 1)");
    await act(async () => {
      ghostAnim.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.equal(
      document.body.findAll((el) => el.className.includes("paper-flip-ghost")).length,
      0,
      "ghost must unmount after WAAPI finishes",
    );
  } finally {
    await act(async () => { root2.unmount(); });
  }
});
