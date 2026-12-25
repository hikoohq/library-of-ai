import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

function installMinimalDom(t, formShellClass) {
  const g = globalThis;
  const keys = [
    "window", "document", "Node", "Element", "HTMLElement", "HTMLIFrameElement",
    "IS_REACT_ACT_ENVIRONMENT", "requestAnimationFrame", "cancelAnimationFrame",
  ];
  const saved = new Map(keys.filter((k) => k in g).map((k) => [k, g[k]]));
  const animateCalls = [];
  const noop = () => {};

  class Node {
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
    set textContent(v) {
      if (this.nodeType === 3 || this.nodeType === 8) { this._text = String(v ?? ""); return; }
      for (const c of this.childNodes) c.parentNode = null;
      this.childNodes = [];
      if (v) this.appendChild(new Node(3, "#text", this.ownerDocument, String(v)));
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
  }

  class Element extends Node {
    constructor(tagName, ownerDocument, ns = "http://www.w3.org/1999/xhtml") {
      super(1, tagName.toUpperCase(), ownerDocument);
      this.tagName = tagName.toUpperCase();
      this.namespaceURI = ns;
      this.attributes = new Map();
      this.dataset = {};
      this.style = { setProperty(k, v) { this[k] = String(v); }, removeProperty(k) { delete this[k]; } };
      this.value = "";
    }
    get className() { return this.attributes.get("class") ?? ""; }
    set className(v) { this.attributes.set("class", String(v)); }
    hasClass(name) { return this.className.split(/\s+/).includes(name); }
    setAttribute(name, val) {
      this.attributes.set(name, String(val));
      if (name.startsWith("data-")) this.dataset[name.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = String(val);
    }
    removeAttribute(name) { this.attributes.delete(name); }
    getAttribute(name) { return this.attributes.get(name) ?? null; }
    hasAttribute(name) { return this.attributes.has(name); }
    addEventListener() {}
    removeEventListener() {}
    focus() {}
    getBoundingClientRect() {
      if (this.hasClass("sld-list-panel")) return { top: 40, left: 10, bottom: 540, right: 330, width: 320, height: 500 };
      if (this.hasClass("paper-cardlist-cell")) return { top: 120, left: 20, bottom: 176, right: 320, width: 300, height: 56 };
      if (this.hasClass(formShellClass)) return { top: 80, left: 360, bottom: 520, right: 960, width: 600, height: 440 };
      return { top: 0, left: 0, bottom: 40, right: 200, width: 200, height: 40 };
    }
    animate(keyframes, options) {
      let resolve;
      const finished = new Promise((res) => { resolve = res; });
      const entry = { el: this, keyframes, options, resolve };
      animateCalls.push(entry);
      return { finished, cancel: noop };
    }
    findAll(pred) {
      const out = [];
      const walk = (n) => {
        for (const c of n.childNodes) {
          if (c instanceof Element) { if (pred(c)) out.push(c); walk(c); }
        }
      };
      walk(this);
      return out;
    }
    closest(sel) {
      const cls = sel.startsWith(".") ? sel.slice(1) : "";
      for (let cur = this; cur instanceof Element; cur = cur.parentNode) if (cls && cur.hasClass(cls)) return cur;
      return null;
    }
    querySelectorAll(sel) {
      const s = sel.trim();
      const ca = /^\.([A-Za-z0-9_-]+)\[([^\]]+)\]$/.exec(s);
      if (ca) return this.findAll((el) => el.hasClass(ca[1]) && el.hasAttribute(ca[2]));
      const m = /^\[([^=\]]+)=['"]?([^'"\]]+)['"]?\]$/.exec(s);
      if (m) return this.findAll((el) => el.getAttribute(m[1]) === m[2]);
      return s.startsWith(".") ? this.findAll((el) => el.hasClass(s.slice(1))) : [];
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null; }
  }

  class Document extends Node {
    constructor() {
      super(9, "#document", null);
      this.documentElement = new Element("html", this);
      this.body = new Element("body", this);
      this.documentElement.appendChild(this.body);
      this.appendChild(this.documentElement);
      this.defaultView = null;
    }
    createElement(tag) { return new Element(tag, this); }
    createElementNS(ns, tag) { return new Element(tag, this, ns); }
    createTextNode(text) { return new Node(3, "#text", this, String(text)); }
    createComment(text) { return new Node(8, "#comment", this, String(text)); }
    addEventListener() {}
    removeEventListener() {}
    querySelector(sel) { return this.documentElement.querySelector(sel); }
    querySelectorAll(sel) { return this.documentElement.querySelectorAll(sel); }
  }

  class IFrameElement extends Element {}
  const document = new Document();
  const win = {
    document, innerWidth: 1280, innerHeight: 800,
    Node, Element, HTMLElement: Element, HTMLIFrameElement: IFrameElement,
    addEventListener: noop, removeEventListener: noop,
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
    requestAnimationFrame: (cb) => setTimeout(cb, 0),
    cancelAnimationFrame: (id) => clearTimeout(id),
    setTimeout, clearTimeout,
  };
  document.defaultView = win;
  Object.assign(g, {
    window: win, document, Node, Element, HTMLElement: Element, HTMLIFrameElement: IFrameElement,
    IS_REACT_ACT_ENVIRONMENT: true,
    requestAnimationFrame: win.requestAnimationFrame,
    cancelAnimationFrame: win.cancelAnimationFrame,
  });

  t.after(() => {
    for (const k of keys) { if (saved.has(k)) g[k] = saved.get(k); else delete g[k]; }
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
  await build({
    bundle: true, format: "cjs", platform: "node", outfile, jsx: "automatic", logLevel: "silent",
    alias: {
      react: dirname(require.resolve("react/package.json")),
      "react-dom": dirname(require.resolve("react-dom/package.json")),
    },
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
  globalThis.MessageChannel = class extends OrigMessageChannel {
    constructor() { super(); openChannels.push(this); }
  };
  t.after(() => {
    for (const ch of openChannels) { ch.port1.close(); ch.port2.close(); }
    globalThis.MessageChannel = OrigMessageChannel;
  });

  const { document, animateCalls } = installMinimalDom(t, "library-create-shell");
  const { React, act, createRoot, PaperToastProvider, UiBridgeProvider, WorkspacesTab } = require(outfile);

  const workspacesDirty = { dirty: false, label: "" };
  const bridge = {
    platform: "darwin",
    homeDir: "/Users/tester",
    invoke: async (method) => (
      method === "workspaces.create"
        ? { id: "ws-flip-1", rootPath: "/Users/tester/hikoo-workspaces/ws-flip-1" }
        : {}
    ),
    onEvent: () => () => undefined,
    getPreferences: async () => ({ locale: "zh-CN", theme: "day", density: "compact", motion: "system" }),
    setPreferences: async (p) => p,
    onPreferencesChange: () => () => undefined,
  };

  const renderTab = (root, props = {}) =>
    root.render(
      React.createElement(
        UiBridgeProvider, { bridge, scrollbars: "native" },
        React.createElement(
          PaperToastProvider, null,
          React.createElement(WorkspacesTab, {
            entries: [], selected: "", embedded: false, revealSeq: 0, createRequestSeq: 0, discardSignal: 0,
            onDirtyChange: (dirty, label) => { workspacesDirty.dirty = dirty; workspacesDirty.label = label; },
            onRequestConfirm: () => {}, onSelect: () => {}, onCreatedWorkspace: async () => {},
            onToggleArchive: () => {}, onNavigateGroup: () => {}, onNavigateChat: () => {},
            onNavigateResumeSeat: () => {}, onResumedWorkbench: () => {}, onSaved: () => {},
            onRefreshSelected: () => {}, onUnregister: () => {}, onLaunchWorkspace: () => {},
            onLaunchWorktree: () => {}, onRemoveWorktree: () => {}, onBranch: () => {},
            onWorktree: () => {}, onClone: () => {}, onExported: () => {}, onCleaned: () => {}, onStatus: () => {},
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

  // Case 2: Saving new Workspace mounts shared .paper-flip-ghost and unmounts after WAAPI completes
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
            id, name: title, rootPath: `/Users/tester/hikoo-workspaces/${id}`,
            cowPolicy: "auto", repoCount: 0, worktreeCount: 0, activeSessionCount: 0,
          }];
          selectedState = id;
          renderTab(root2, { entries: entriesState, selected: selectedState, createRequestSeq: 1 });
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

    const ghostAnim = animateCalls.find((c) => c.el.hasClass("paper-flip-ghost"));
    assert.ok(ghostAnim, "saving WorkspaceCreatePane must mount and animate shared .paper-flip-ghost");
    await act(async () => {
      ghostAnim.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.equal(
      document.body.findAll((el) => el.hasClass("paper-flip-ghost")).length,
      0,
      "ghost must unmount after WAAPI finishes",
    );
  } finally {
    await act(async () => { root2.unmount(); });
  }
});
