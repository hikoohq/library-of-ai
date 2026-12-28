import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { build as esbuild } from "esbuild";

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeReactStubContents() {
  return [
    "let slots = [];",
    "let idx = 0;",
    "let pendingEffects = [];",
    "let cleanups = new Map();",
    "export function __reset() {",
    "  for (const fn of cleanups.values()) fn?.();",
    "  slots = []; idx = 0; pendingEffects = []; cleanups.clear();",
    "}",
    "export function __beginRender() { idx = 0; pendingEffects = []; }",
    "export function __flushEffects() {",
    "  for (const eff of pendingEffects) {",
    "    const prev = cleanups.get(eff.slot);",
    "    if (prev) prev();",
    "    const next = eff.fn();",
    "    cleanups.set(eff.slot, typeof next === 'function' ? next : null);",
    "  }",
    "  pendingEffects = [];",
    "}",
    "const depsChanged = (a, b) => !a || !b || a.length !== b.length || a.some((v, i) => !Object.is(v, b[i]));",
    "export const createElement = (type, props, ...children) => ({ type, props: props ?? {}, children });",
    "export const createPortal = (c) => c;",
    "export const Fragment = Symbol.for('react.fragment');",
    "export const memo = (fn) => fn;",
    "export function useState(init) {",
    "  const i = idx++;",
    "  if (!(i in slots)) {",
    "    const entry = { value: typeof init === 'function' ? init() : init, set: null };",
    "    entry.set = (v) => { entry.value = typeof v === 'function' ? v(entry.value) : v; };",
    "    slots[i] = entry;",
    "  }",
    "  return [slots[i].value, slots[i].set];",
    "}",
    "export function useRef(init) {",
    "  const i = idx++;",
    "  if (!(i in slots)) slots[i] = { current: init };",
    "  return slots[i];",
    "}",
    "export function useEffect(fn, deps) {",
    "  const i = idx++;",
    "  const prev = slots[i];",
    "  if (!prev || depsChanged(prev.deps, deps)) {",
    "    slots[i] = { deps };",
    "    pendingEffects.push({ slot: i, fn });",
    "  }",
    "}",
    "export const useLayoutEffect = useEffect;",
    "export function useMemo(fn, deps) {",
    "  const i = idx++;",
    "  const prev = slots[i];",
    "  if (!prev || depsChanged(prev.deps, deps)) slots[i] = { deps, value: fn() };",
    "  return slots[i].value;",
    "}",
    "export function useCallback(fn, deps) {",
    "  const i = idx++;",
    "  const prev = slots[i];",
    "  if (!prev || depsChanged(prev.deps, deps)) slots[i] = { deps, value: fn };",
    "  return slots[i].value;",
    "}",
    "export const jsx = createElement;",
    "export const jsxs = createElement;",
    "export default { createElement, Fragment, memo, useState, useEffect, useMemo, useCallback, useRef };",
  ].join("\n");
}

/** The stub React leaves components undrawn; a file row has no state, so it can be drawn while walking the tree. */
function drawn(node) {
  // esbuild may append a number to the function's name.
  return node?.type?.name?.startsWith("WorkspaceFileRow") ? node.type(node.props) : node;
}

function collectText(node, out = []) {
  node = drawn(node);
  if (node == null || typeof node === "boolean") return out;
  if (typeof node === "string" || typeof node === "number") {
    out.push(String(node));
    return out;
  }
  if (Array.isArray(node)) {
    for (const item of node) collectText(item, out);
    return out;
  }
  if (typeof node === "object") {
    if (node.props?.children !== undefined) collectText(node.props.children, out);
    if (Array.isArray(node.children)) collectText(node.children, out);
  }
  return out;
}

function findNode(node, pred) {
  node = drawn(node);
  if (!node || typeof node !== "object") return null;
  if (pred(node)) return node;
  const children = Array.isArray(node.props?.children)
    ? node.props.children
    : node.props?.children !== undefined
      ? [node.props.children]
      : [];
  for (const c of children) {
    const hit = findNode(c, pred);
    if (hit) return hit;
  }
  return null;
}

const findClickableIn = (node) => findNode(node, (n) => typeof n.props?.onClick === "function");

async function loadLibraryAppHarness() {
  const resolveDir = fileURLToPath(new URL("../src", import.meta.url));
  const stubPlugin = {
    name: "library-app-stubs",
    setup(b) {
      b.onResolve({ filter: /^react(?:-dom)?(?:\/.*)?$/ }, (args) => ({
        path: args.path,
        namespace: "react-stub",
      }));
      b.onLoad({ filter: /.*/, namespace: "react-stub" }, () => ({
        contents: makeReactStubContents(),
        loader: "js",
      }));
      b.onResolve({ filter: /^@hikoo-core\/ai-weaver-ui\/react$/ }, () => ({
        path: "weaver-react-stub",
        namespace: "weaver-stub",
      }));
      b.onLoad({ filter: /.*/, namespace: "weaver-stub" }, () => ({
        contents: [
          "import { useState } from 'react';",
          "let activeBridge = null;",
          "let lastWorkspacesTabProps = null;",
          "const listeners = new Map();",
          "export function __setBridge(b) { activeBridge = b; }",
          "export function __getWorkspacesTabProps() { return lastWorkspacesTabProps; }",
          "export function __clearState() { listeners.clear(); lastWorkspacesTabProps = null; }",
          "export function __emitEvent(topic, payload) {",
          "  const set = listeners.get(topic);",
          "  if (!set) return;",
          "  for (const fn of [...set]) fn(payload);",
          "}",
          "const noop = () => null;",
          "export const Button = noop;",
          "export const ConfirmDialog = noop;",
          "export const GuideTriggerButton = noop;",
          "export const IdentityQuickLaunchDialog = noop;",
          "export const IdentityWorkbench = noop;",
          "export const LightDialog = noop;",
          "export const PaperTabs = (props) => props;",
          "export const ProgressiveGuidePanel = noop;",
          "export const StandaloneSettingsPanel = noop;",
          "export const isEmbeddedHash = () => true;",
          "export const formatVortexError = (e) => String(e ?? '');",
          "const stableToast = { push() { return '1'; }, dismiss() {} };",
          "const stableGuide = { open: false, setOpen() {}, toggle() {}, needsAttention: false };",
          "const stablePrefs = { preferences: { locale: 'zh-CN', theme: 'day' } };",
          "export const usePaperToast = () => stableToast;",
          "let lastKeepAlive = { active: false, reason: '' };",
          "export const useKeepViewAlive = (active, reason = '') => { lastKeepAlive = { active: Boolean(active), reason }; };",
          "export const __getKeepAlive = () => lastKeepAlive;",
          "export const usePersistedSubView = (_k, _l, d) => useState(d);",
          "export const useProgressiveGuideState = () => stableGuide;",
          "export const useUiBridge = () => activeBridge;",
          "export const useUiLocale = () => 'zh-CN';",
          "export const useUiPreferences = () => stablePrefs;",
          "export const supportsTuiLaunch = () => false;",
          "export const supportsTuiResume = () => false;",
          "export const tuiLaunchUnsupportedHint = () => '';",
          "export function useUiEvent(topic, handler) {",
          "  let set = listeners.get(topic);",
          "  if (!set) listeners.set(topic, (set = new Set()));",
          "  set.clear();",
          "  set.add(handler);",
          "}",
          "export function __setWorkspacesTabProps(p) { lastWorkspacesTabProps = p; }",
        ].join("\n"),
        loader: "js",
      }));
      b.onResolve({ filter: /^@hikoo-core\/ai-weaver-ui\/terminal$/ }, () => ({
        path: "terminal-stub",
        namespace: "terminal-stub",
      }));
      b.onLoad({ filter: /.*/, namespace: "terminal-stub" }, () => ({
        contents: "export const CliWorkbench = () => null;",
        loader: "js",
      }));
      b.onResolve({ filter: /^\.\/components\/(?:CloneMaterialDrawer|GitActionDrawer|HistorianTab|WorkspacesTab)\.js$/ }, (args) => ({
        path: args.path,
        namespace: "comp-stub",
      }));
      b.onLoad({ filter: /.*/, namespace: "comp-stub" }, () => ({
        contents: [
          "import { __setWorkspacesTabProps } from '@hikoo-core/ai-weaver-ui/react';",
          "export const CloneMaterialDrawer = () => null;",
          "export const GitActionDrawer = () => null;",
          "export const HistorianTab = () => null;",
          "export const WorkspacesTab = (props) => { __setWorkspacesTabProps(props); return null; };",
        ].join("\n"),
        loader: "js",
      }));
    },
  };
  const built = await esbuild({
    stdin: {
      contents:
        'export { __reset, __beginRender, __flushEffects } from "react";\n' +
        'export { __setBridge, __getWorkspacesTabProps, __clearState, __emitEvent } from "@hikoo-core/ai-weaver-ui/react";\n' +
        'export { LibraryApp } from "./LibraryApp.tsx";\n',
      resolveDir,
      loader: "tsx",
    },
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    jsx: "automatic",
    plugins: [stubPlugin],
  });
  const code = built.outputFiles[0].text;
  return import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`);
}

async function loadWorkspaceFilesPaneHarness() {
  const resolveDir = fileURLToPath(new URL("../src/components", import.meta.url));
  const stubPlugin = {
    name: "files-pane-stubs",
    setup(b) {
      b.onResolve({ filter: /^react(?:-dom)?(?:\/.*)?$/ }, (args) => ({
        path: args.path,
        namespace: "react-stub",
      }));
      b.onLoad({ filter: /.*/, namespace: "react-stub" }, () => ({
        contents: makeReactStubContents(),
        loader: "js",
      }));
      b.onResolve({ filter: /^@hikoo-core\/ai-weaver-ui\/react$/ }, () => ({
        path: "weaver-react-stub",
        namespace: "weaver-stub",
      }));
      b.onLoad({ filter: /.*/, namespace: "weaver-stub" }, () => ({
        contents: [
          "let activeBridge = null;",
          "export function __setBridge(b) { activeBridge = b; }",
          "const passthrough = ({ children, onClick, disabled }) => ({ type: 'Button', props: { children, onClick, disabled } });",
          "export const ActionableErrorNotice = () => null;",
          "export const Button = passthrough;",
          "export const canOfferSystemDefaultOpen = () => true;",
          "export const EmptyState = ({ title, text }) => ({ type: 'EmptyState', props: { children: [title, text] } });",
          "export const Field = ({ children }) => ({ type: 'Field', props: { children } });",
          "export const isUnrecognizedKeyRpcError = () => false;",
          "export const LightDialog = ({ open, children, footer }) => (open ? { type: 'LightDialog', props: { children: [children, footer] } } : null);",
          "export const LocalFileFallbackActions = () => null;",
          "export const LocalMediaPlayer = () => null;",
          "export const MarkdownContent = () => null;",
          "export const Notice = ({ text }) => ({ type: 'Notice', props: { children: text } });",
          "export const StatusBadge = passthrough;",
          "export const dialogStack = { push() { return () => {}; }, size() { return 0; } };",
          "export const formatVortexError = (e) => String(e ?? '');",
          "const pushedToasts = [];",
          "const stableToast = { push(item) { pushedToasts.push(item); return String(pushedToasts.length); }, dismiss() {} };",
          "export function __getToasts() { return pushedToasts; }",
          "export function __clearToasts() { pushedToasts.length = 0; }",
          "export const usePaperToast = () => stableToast;",
          "let lastKeepAlive = { active: false, reason: '' };",
          "export const useKeepViewAlive = (active, reason = '') => { lastKeepAlive = { active: Boolean(active), reason }; };",
          "export const __getKeepAlive = () => lastKeepAlive;",
          "export const useUiBridge = () => activeBridge;",
          "export const useUiLocale = () => 'zh-CN';",
          "export const supportsTuiLaunch = () => false;",
          "export const supportsTuiResume = () => false;",
          "export const tuiLaunchUnsupportedHint = () => '';",
        ].join("\n"),
        loader: "js",
      }));
      b.onResolve({ filter: /^\.\/WorkspaceFilesConfirmDialogs\.js$/ }, () => ({
        path: "dialogs-stub",
        namespace: "dialogs-stub",
      }));
      b.onLoad({ filter: /.*/, namespace: "dialogs-stub" }, () => ({
        contents: "export const WorkspaceFilesConfirmDialogs = () => null;",
        loader: "js",
      }));
    },
  };
  const built = await esbuild({
    stdin: {
      contents:
        'export { __reset, __beginRender, __flushEffects } from "react";\n' +
        'export { __setBridge, __getToasts, __clearToasts, __getKeepAlive } from "@hikoo-core/ai-weaver-ui/react";\n' +
        'export { WorkspaceFilesPane } from "./WorkspaceFilesPane.tsx";\n',
      resolveDir,
      loader: "tsx",
    },
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    jsx: "automatic",
    plugins: [stubPlugin],
  });
  const code = built.outputFiles[0].text;
  return import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`);
}

describe("Items 6 & 8: library-of-ai WorkspaceFilesPane two-phase shallow loading and LibraryApp hidden hibernation", () => {
  it("Item 6: WorkspaceFilesPane loads root shallow first with calculating placeholder (never 0 B / >= 0 B), then upgrades async and discards stale Phase 2 on workspace switch", async () => {
    const mod = await loadWorkspaceFilesPaneHarness();
    mod.__reset();

    const prevWindow = globalThis.window;
    globalThis.window = {
      setTimeout,
      clearTimeout,
      addEventListener() {},
      removeEventListener() {},
    };

    try {
      const ws1FullDeferred = createDeferred();
      const calls = [];
      mod.__setBridge({
        invoke: async (method, params) => {
          calls.push({ method, params: { ...params } });
          if (method !== "workspaces.files.list") return {};
          if (params.workspaceId === "ws-1" && params.shallow === true) {
            return {
              workspaceId: "ws-1",
              rootPath: "/ws/one",
              relativePath: "",
              entries: [
                { name: "src", relativePath: "src", kind: "dir", size: 0, sizePartial: true, mtime: "2026-12-23T00:00:00Z" },
                { name: "README.md", relativePath: "README.md", kind: "file", size: 256, mtime: "2026-12-23T00:00:00Z" },
              ],
              totalBytes: undefined,
              totalBytesPartial: true,
              statsPending: true,
              truncated: false,
            };
          }
          if (params.workspaceId === "ws-1" && params.shallow === false) {
            return ws1FullDeferred.promise;
          }
          if (params.workspaceId === "ws-2" && params.shallow === true) {
            return {
              workspaceId: "ws-2",
              rootPath: "/ws/two",
              relativePath: "",
              entries: [
                { name: "package.json", relativePath: "package.json", kind: "file", size: 512, mtime: "2026-12-23T00:00:00Z" },
              ],
              totalBytes: 512,
              totalBytesPartial: false,
              statsPending: false,
              truncated: false,
            };
          }
          return { workspaceId: params.workspaceId, rootPath: "/ws", relativePath: "", entries: [], totalBytes: 0, truncated: false };
        },
      });

      const makeDetail = (id) => ({
        id,
        name: id,
        rootPath: `/ws/${id}`,
        rootMissing: false,
        repos: [],
      });

      const render = (workspaceId) => {
        mod.__beginRender();
        const tree = mod.WorkspaceFilesPane({
          active: true,
          detail: makeDetail(workspaceId),
          focusDocsSeq: 0,
          refreshSignal: 0,
          onGoRebindRoot() {},
          onUnregister() {},
          onWorkspaceChanged() {},
        });
        mod.__flushEffects();
        return tree;
      };

      render("ws-1");
      await new Promise((r) => setTimeout(r, 0));
      assert.equal(calls.length, 2);
      assert.equal(calls[0].params.workspaceId, "ws-1");
      assert.equal(calls[0].params.shallow, true);
      assert.equal(calls[1].params.workspaceId, "ws-1");
      assert.equal(calls[1].params.shallow, false);

      const pendingTree = render("ws-1");
      const pendingText = collectText(pendingTree).join(" ");
      assert.match(pendingText, /计算中/);
      assert.doesNotMatch(pendingText, /≥\s*0\s*B/);
      assert.match(pendingText, /README\.md/);

      render("ws-2");
      await new Promise((r) => setTimeout(r, 0));

      ws1FullDeferred.resolve({
        workspaceId: "ws-1",
        rootPath: "/ws/one",
        relativePath: "",
        entries: [
          { name: "STALE_WS1_LEAK.txt", relativePath: "STALE_WS1_LEAK.txt", kind: "file", size: 999, mtime: "2026-12-23T00:00:00Z" },
        ],
        totalBytes: 999,
        totalBytesPartial: false,
        statsPending: false,
        truncated: false,
      });
      await new Promise((r) => setTimeout(r, 0));

      const ws2Tree = render("ws-2");
      const ws2Text = collectText(ws2Tree).join(" ");
      assert.match(ws2Text, /package\.json/);
      assert.doesNotMatch(ws2Text, /STALE_WS1_LEAK/);
    } finally {
      mod.__reset();
      globalThis.window = prevWindow;
    }
  });

  it("Item 8: LibraryApp performs 0 RPCs on hidden opendata bursts and zero-dirty return, coalesces dirty return into 1 refresh, and uses listOnly for tag updates", async () => {
    const mod = await loadLibraryAppHarness();
    mod.__reset();
    mod.__clearState();

    const docListeners = new Map();
    const prevWindow = globalThis.window;
    const prevDocument = globalThis.document;
    globalThis.window = {
      location: { hash: "", pathname: "/", search: "" },
      history: { replaceState() {} },
      addEventListener() {},
      removeEventListener() {},
      setTimeout,
      clearTimeout,
    };
    const fakeDocument = {
      hidden: false,
      documentElement: { lang: "zh-CN", dataset: {} },
      addEventListener(type, fn) {
        if (!docListeners.has(type)) docListeners.set(type, new Set());
        docListeners.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        docListeners.get(type)?.delete(fn);
      },
    };
    globalThis.document = fakeDocument;

    try {
      const calls = [];
      let tagVersion = 1;
      mod.__setBridge({
        invoke: async (method) => {
          calls.push(method);
          if (method === "workspaces.list") {
            return {
              workspaces: [
                {
                  id: "ws-1",
                  name: "Workspace 1",
                  rootPath: "/ws/1",
                  userTags: tagVersion === 1 ? ["alpha"] : ["alpha", "perf"],
                  repos: [],
                },
              ],
              issues: [],
            };
          }
          if (method === "workspaces.get") {
            return {
              id: "ws-1",
              name: "Workspace 1",
              rootPath: "/ws/1",
              userTags: ["alpha"],
              repos: [],
              rootMissing: false,
            };
          }
          return {};
        },
      });

      const render = () => {
        mod.__beginRender();
        const tree = mod.LibraryApp();
        mod.__flushEffects();
        return tree;
      };

      render();
      await new Promise((r) => setTimeout(r, 15));
      render();
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(calls.filter((m) => m === "workspaces.list").length, 1);
      assert.equal(calls.filter((m) => m === "workspaces.get").length, 1);
      calls.length = 0;

      mod.__emitEvent("shell.visibility", { visible: false });
      mod.__emitEvent("opendata.changed", { kind: "gateway" });
      mod.__emitEvent("shell.visibility", { visible: true });
      await new Promise((r) => setTimeout(r, 110));
      assert.deepEqual(calls, []);

      mod.__emitEvent("shell.visibility", { visible: false });
      mod.__emitEvent("opendata.changed", { kind: "workspace" });
      mod.__emitEvent("opendata.changed", { kind: "workspace" });
      mod.__emitEvent("opendata.changed", { kind: "user-tags", resourceKind: "workspace" });
      mod.__emitEvent("hikoo.library-of-ai.changed", { workspaceId: "ws-1" });
      mod.__emitEvent("hikoo.as-ai-has-written.changed", { workspaceId: "ws-1" });
      await new Promise((r) => setTimeout(r, 110));
      assert.deepEqual(calls, []);

      mod.__emitEvent("shell.visibility", { visible: true });
      await new Promise((r) => setTimeout(r, 110));
      assert.equal(calls.filter((m) => m === "workspaces.list").length, 1);
      assert.equal(calls.filter((m) => m === "workspaces.get").length, 1);
      calls.length = 0;

      tagVersion = 2;
      mod.__emitEvent("opendata.changed", { kind: "user-tags", resourceKind: "workspace" });
      await new Promise((r) => setTimeout(r, 110));
      assert.equal(calls.filter((m) => m === "workspaces.list").length, 1);
      assert.equal(calls.filter((m) => m === "workspaces.get").length, 0);
      calls.length = 0;

      mod.__emitEvent("shell.visibility", { visible: false });
      mod.__emitEvent("throne.reconnected", {});
      await new Promise((r) => setTimeout(r, 110));
      assert.deepEqual(calls, []);

      mod.__emitEvent("shell.visibility", { visible: true });
      await new Promise((r) => setTimeout(r, 110));
      assert.equal(calls.filter((m) => m === "workspaces.list").length, 1);
      assert.equal(calls.filter((m) => m === "workspaces.get").length, 1);
    } finally {
      mod.__reset();
      mod.__clearState();
      globalThis.window = prevWindow;
      globalThis.document = prevDocument;
    }
  });

  it("BULL/B-08 & BULL/B-09/BEAR/B-1: exits calculating state on Phase 2 failure while preserving Phase 1 entries, and enriches expanded subdirectories with Git markers & sizes via bounded Phase 2", async () => {
    const mod = await loadWorkspaceFilesPaneHarness();
    mod.__reset();

    const prevWindow = globalThis.window;
    globalThis.window = {
      setTimeout,
      clearTimeout,
      addEventListener() {},
      removeEventListener() {},
    };

    try {
      const findTreeItem = (node, targetPath) => {
        node = drawn(node);
        if (!node || typeof node !== "object") return null;
        if (node.props?.["data-file-path"] === targetPath) return node;
        const children = Array.isArray(node.props?.children)
          ? node.props.children
          : node.props?.children
            ? [node.props.children]
            : [];
        for (const c of children) {
          const hit = findTreeItem(c, targetPath);
          if (hit) return hit;
        }
        return null;
      };
      const findClickable = (node) => {
        if (!node || typeof node !== "object") return null;
        if (typeof node.props?.onClick === "function") return node;
        const children = Array.isArray(node.props?.children)
          ? node.props.children
          : node.props?.children
            ? [node.props.children]
            : [];
        for (const c of children) {
          const hit = findClickable(c);
          if (hit) return hit;
        }
        return null;
      };

      let failRootFull = true;
      const subFullDeferred = createDeferred();
      const calls = [];
      mod.__setBridge({
        invoke: async (method, params) => {
          calls.push({ method, params: { ...params } });
          if (method !== "workspaces.files.list") return {};
          if (!params.relativePath && params.shallow === true) {
            return {
              workspaceId: "ws-fail",
              rootPath: "/ws/fail",
              relativePath: "",
              entries: [
                { name: "src", relativePath: "src", kind: "dir", size: 0, sizePartial: true, mtime: "2026-12-23T00:00:00Z" },
                { name: "README.md", relativePath: "README.md", kind: "file", size: 128, mtime: "2026-12-23T00:00:00Z" },
              ],
              totalBytes: undefined,
              totalBytesPartial: true,
              statsPending: true,
              truncated: false,
            };
          }
          if (!params.relativePath && params.shallow === false) {
            if (failRootFull) throw new Error("git status failed");
            return {
              workspaceId: "ws-fail",
              rootPath: "/ws/fail",
              relativePath: "",
              entries: [
                { name: "src", relativePath: "src", kind: "dir", size: 4096, mtime: "2026-12-23T00:00:00Z", gitStatus: "dirty", dirtyCount: 1 },
                { name: "README.md", relativePath: "README.md", kind: "file", size: 128, mtime: "2026-12-23T00:00:00Z" },
              ],
              totalBytes: 4224,
              totalBytesPartial: false,
              statsPending: false,
              truncated: false,
            };
          }
          if (params.relativePath === "src" && params.shallow === true) {
            return {
              workspaceId: "ws-fail",
              rootPath: "/ws/fail",
              relativePath: "src",
              entries: [
                { name: "nested", relativePath: "src/nested", kind: "dir", size: 0, sizePartial: true, mtime: "2026-12-23T00:00:00Z" },
                { name: "a.ts", relativePath: "src/a.ts", kind: "file", size: 64, mtime: "2026-12-23T00:00:00Z" },
              ],
              statsPending: true,
              totalBytesPartial: true,
              truncated: false,
            };
          }
          if (params.relativePath === "src" && params.shallow === false) {
            return subFullDeferred.promise;
          }
          return { workspaceId: params.workspaceId, rootPath: "/ws/fail", relativePath: params.relativePath ?? "", entries: [], truncated: false };
        },
      });

      const detail = { id: "ws-fail", name: "ws-fail", rootPath: "/ws/fail", rootMissing: false, repos: [] };
      const render = () => {
        mod.__beginRender();
        const tree = mod.WorkspaceFilesPane({
          active: true,
          detail,
          focusDocsSeq: 0,
          refreshSignal: 0,
          onGoRebindRoot() {},
          onUnregister() {},
          onWorkspaceChanged() {},
        });
        mod.__flushEffects();
        return tree;
      };

      // Part A (BULL/B-09 & BEAR/B-1): Root Phase 2 rejects -> calculating text MUST disappear & Phase 1 entries remain!
      render();
      await new Promise((r) => setTimeout(r, 15));
      const failedTree = render();
      const failedText = collectText(failedTree).join(" ");
      assert.match(failedText, /README\.md/, "Phase 1 entries must stay visible when Phase 2 fails");
      assert.doesNotMatch(failedText, /计算中/, "calculating state must NOT stay stuck after Phase 2 fails");
      assert.match(failedText, /暂不可用/, "should surface unavailable status cue when Phase 2 fails");

      // Part B (BULL/B-08): Expand 'src' -> shallow first, then bounded Phase 2 enriches 'src/a.ts' with gitStatus M & 'src/nested' with real size!
      const srcRow = findTreeItem(failedTree, "src");
      assert.ok(srcRow, "expected 'src' directory treeitem");
      const srcBtn = findClickable(srcRow);
      assert.ok(srcBtn, "expected clickable expand control for 'src'");
      srcBtn.props.onClick({ stopPropagation() {} });
      await new Promise((r) => setTimeout(r, 15));
      const shallowSubTree = render();
      const shallowSubText = collectText(shallowSubTree).join(" ");
      assert.match(shallowSubText, /a\.ts/, "shallow subdir expand must show a.ts immediately");
      assert.ok(
        calls.some((c) => c.params.relativePath === "src" && c.params.shallow === false),
        "expanding subdir must schedule background Phase 2 shallow=false for that subtree",
      );

      subFullDeferred.resolve({
        workspaceId: "ws-fail",
        rootPath: "/ws/fail",
        relativePath: "src",
        entries: [
          { name: "nested", relativePath: "src/nested", kind: "dir", size: 2048, mtime: "2026-12-23T00:00:00Z" },
          { name: "a.ts", relativePath: "src/a.ts", kind: "file", size: 64, mtime: "2026-12-23T00:00:00Z", gitStatus: "M" },
        ],
        statsPending: false,
        truncated: false,
      });
      await new Promise((r) => setTimeout(r, 15));
      const fullSubTree = render();
      const fullSubText = collectText(fullSubTree).join(" ");
      assert.match(fullSubText, /2\.0 KB|2 KB/, "expanded subdir nested folder must receive computed size");
      assert.match(fullSubText, /\bM\b/, "expanded subdir modified file must receive Git M marker");
    } finally {
      mod.__reset();
      globalThis.window = prevWindow;
    }
  });

  it("BULL/B-10: consumes hidden-period dirty events and reconnects that arrived while initial workspaces.list was still in flight", async () => {
    const mod = await loadLibraryAppHarness();
    mod.__reset();
    mod.__clearState();

    const prevWindow = globalThis.window;
    const prevDocument = globalThis.document;
    globalThis.window = {
      location: { hash: "", pathname: "/", search: "" },
      history: { replaceState() {} },
      addEventListener() {},
      removeEventListener() {},
      setTimeout,
      clearTimeout,
    };
    globalThis.document = {
      hidden: false,
      documentElement: { lang: "zh-CN", dataset: {} },
      addEventListener() {},
      removeEventListener() {},
    };

    try {
      const firstListDeferred = createDeferred();
      let listCalls = 0;
      mod.__setBridge({
        invoke: async (method) => {
          if (method === "workspaces.list") {
            listCalls += 1;
            if (listCalls === 1) return firstListDeferred.promise;
            return {
              workspaces: [{ id: "ws-fresh", name: "Fresh WS", rootPath: "/ws/fresh", userTags: [], repos: [] }],
              issues: [],
            };
          }
          if (method === "workspaces.get") {
            return { id: "ws-fresh", name: "Fresh WS", rootPath: "/ws/fresh", userTags: [], repos: [], rootMissing: false };
          }
          return {};
        },
      });

      const render = () => {
        mod.__beginRender();
        const tree = mod.LibraryApp();
        mod.__flushEffects();
        return tree;
      };

      // 1. Initial workspaces.list hangs -> hide -> workspace change -> return visible BEFORE initial list settles!
      render();
      assert.equal(listCalls, 1);
      mod.__emitEvent("shell.visibility", { visible: false });
      mod.__emitEvent("opendata.changed", { kind: "workspace" });
      mod.__emitEvent("shell.visibility", { visible: true });

      // 2. Now initial workspaces.list settles -> MUST automatically consume pending hidden dirty flag with 1 merged refetch!
      firstListDeferred.resolve({
        workspaces: [{ id: "ws-old", name: "Old WS", rootPath: "/ws/old", userTags: [], repos: [] }],
        issues: [],
      });
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(listCalls, 2, "initial load settling while visible with hidden dirty flag must trigger 1 catch-up refresh");

      // 3. Sub-case: initial workspaces.list FAILS while hidden reconnect happened -> must STILL recover once visible!
      mod.__reset();
      mod.__clearState();
      const failingFirst = createDeferred();
      let failCaseCalls = 0;
      mod.__setBridge({
        invoke: async (method) => {
          if (method === "workspaces.list") {
            failCaseCalls += 1;
            if (failCaseCalls === 1) return failingFirst.promise;
            return { workspaces: [], issues: [] };
          }
          return {};
        },
      });
      render();
      assert.equal(failCaseCalls, 1);
      mod.__emitEvent("shell.visibility", { visible: false });
      mod.__emitEvent("throne.reconnected", {});
      mod.__emitEvent("shell.visibility", { visible: true });
      failingFirst.reject(new Error("initial daemon disconnected"));
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(failCaseCalls, 2, "failed initial load followed by hidden reconnect must auto-recover on settle");
    } finally {
      mod.__reset();
      mod.__clearState();
      globalThis.window = prevWindow;
      globalThis.document = prevDocument;
    }
  });

  it("#167 P0: clears stale fileData/editor on slow file switch to prevent cross-file overwrite, and guards reloadAll against stale/transient subdir failures so unsaved draft protection is never dropped", async () => {
    const mod = await loadWorkspaceFilesPaneHarness();
    mod.__reset();
    mod.__clearToasts();

    const prevWindow = globalThis.window;
    globalThis.window = {
      setTimeout,
      clearTimeout,
      addEventListener() {},
      removeEventListener() {},
    };

    const findNode = (node, pred) => {
      node = drawn(node);
      if (!node || typeof node !== "object") return null;
      if (pred(node)) return node;
      const children = Array.isArray(node.props?.children)
        ? node.props.children
        : node.props?.children !== undefined
          ? [node.props.children]
          : [];
      for (const c of children) {
        const hit = findNode(c, pred);
        if (hit) return hit;
      }
      return null;
    };
    const findClickableIn = (node) => findNode(node, (n) => typeof n.props?.onClick === "function");

    try {
      const readBDeferred = createDeferred();
      const firstSubReloadDeferred = createDeferred();
      let subDocsCallCount = 0;
      let subDocsMode = "ok";
      const writeCalls = [];
      const dirtyHistory = [];

      mod.__setBridge({
        invoke: async (method, params) => {
          if (method === "workspaces.files.list") {
            if (!params.relativePath) {
              return {
                workspaceId: "ws-167",
                rootPath: "/ws/167",
                relativePath: "",
                entries: [
                  { name: "docs", relativePath: "docs", kind: "dir", size: 128, mtime: "2026-12-24T00:00:00Z" },
                  { name: "a.md", relativePath: "a.md", kind: "file", size: 12, mtime: "2026-12-24T00:00:00Z" },
                  { name: "b.md", relativePath: "b.md", kind: "file", size: 12, mtime: "2026-12-24T00:00:00Z" },
                ],
                totalBytes: 152,
                statsPending: false,
                truncated: false,
              };
            }
            if (params.relativePath === "docs") {
              subDocsCallCount += 1;
              if (subDocsMode === "hang-first" && subDocsCallCount === 2) {
                return firstSubReloadDeferred.promise;
              }
              if (subDocsMode === "transient-error") {
                throw new Error("transient IO timeout");
              }
              if (subDocsMode === "not-found") {
                const err = new Error("目录不存在");
                err.code = "NOT_FOUND";
                err.details = { code: "WORKSPACE_FILE_NOT_FOUND", path: "docs" };
                throw err;
              }
              return {
                workspaceId: "ws-167",
                rootPath: "/ws/167",
                relativePath: "docs",
                entries: [
                  { name: "plan.md", relativePath: "docs/plan.md", kind: "file", size: 20, mtime: "2026-12-24T00:00:00Z" },
                ],
                statsPending: false,
                truncated: false,
              };
            }
          }
          if (method === "workspaces.files.read") {
            if (params.relativePath === "a.md") {
              return {
                workspaceId: "ws-167",
                relativePath: "a.md",
                name: "a.md",
                kind: "text",
                editable: true,
                tooLarge: false,
                isMarkdown: true,
                size: 12,
                mtime: "2026-12-24T00:00:00Z",
                etag: "etag-a",
                content: "original A",
              };
            }
            if (params.relativePath === "b.md") {
              return readBDeferred.promise;
            }
            if (params.relativePath === "docs/plan.md") {
              return {
                workspaceId: "ws-167",
                relativePath: "docs/plan.md",
                name: "plan.md",
                kind: "text",
                editable: true,
                tooLarge: false,
                isMarkdown: true,
                size: 20,
                mtime: "2026-12-24T00:00:00Z",
                etag: "etag-plan",
                content: "original plan",
              };
            }
          }
          if (method === "workspaces.files.write") {
            writeCalls.push({ ...params });
            return {
              workspaceId: params.workspaceId,
              relativePath: params.relativePath,
              size: params.content.length,
              mtime: "2026-12-24T00:01:00Z",
              etag: "etag-saved",
            };
          }
          return {};
        },
      });

      const detail = { id: "ws-167", name: "ws-167", rootPath: "/ws/167", rootMissing: false, repos: [] };
      const handleDirtyChange = (dirty, filePath) => dirtyHistory.push({ dirty, filePath });
      let refreshSig = 0;
      const render = () => {
        mod.__beginRender();
        const tree = mod.WorkspaceFilesPane({
          active: true,
          detail,
          focusDocsSeq: 0,
          refreshSignal: refreshSig,
          onDirtyChange: handleDirtyChange,
          onGoRebindRoot() {},
          onUnregister() {},
          onWorkspaceChanged() {},
        });
        mod.__flushEffects();
        return tree;
      };

      // Part 1: Open a.md, then switch to slow-loading b.md -> old fileData & Edit controls must vanish immediately!
      render();
      await new Promise((r) => setTimeout(r, 15));
      let tree = render();
      const rowA = findNode(tree, (n) => n.props?.["data-file-path"] === "a.md");
      findClickableIn(rowA).props.onClick({ stopPropagation() {} });
      await new Promise((r) => setTimeout(r, 15));
      tree = render();
      const editBtnA = findNode(tree, (n) => n.type === "button" && collectText(n).join("") === "编辑");
      assert.ok(editBtnA, "a.md should show Edit button once loaded");

      const rowB = findNode(tree, (n) => n.props?.["data-file-path"] === "b.md");
      findClickableIn(rowB).props.onClick({ stopPropagation() {} });
      tree = render();

      // While b.md is still loading, Edit button must NOT be exposed (would edit stale fileData = a.md!)
      const staleEditBtn = findNode(tree, (n) => n.type === "button" && collectText(n).join("") === "编辑");
      assert.equal(staleEditBtn, null, "must clear old fileData and hide Edit controls while switching to slow b.md");
      assert.match(collectText(tree).join(" "), /正在读取文件/, "must show loading placeholder while b.md loads");

      // Finish loading b.md -> Edit & Save must target b.md, never a.md
      readBDeferred.resolve({
        workspaceId: "ws-167",
        relativePath: "b.md",
        name: "b.md",
        kind: "text",
        editable: true,
        tooLarge: false,
        isMarkdown: true,
        size: 12,
        mtime: "2026-12-24T00:00:00Z",
        etag: "etag-b",
        content: "original B",
      });
      await new Promise((r) => setTimeout(r, 15));
      tree = render();
      const editBtnB = findNode(tree, (n) => n.type === "button" && collectText(n).join("") === "编辑");
      assert.ok(editBtnB);
      editBtnB.props.onClick();
      tree = render();
      const textareaB = findNode(tree, (n) => n.type === "textarea");
      assert.ok(textareaB);
      assert.equal(mod.__getKeepAlive().active, false);
      textareaB.props.onChange({ target: { value: "updated B" } });
      tree = render();
      assert.deepEqual(mod.__getKeepAlive(), { active: true, reason: "dirty" });
      const saveBtnB = findNode(tree, (n) => typeof n.props?.onClick === "function" && collectText(n).join("") === "保存");
      assert.ok(saveBtnB && !saveBtnB.props.disabled);
      await saveBtnB.props.onClick();
      await new Promise((r) => setTimeout(r, 15));
      tree = render();
      assert.equal(mod.__getKeepAlive().active, false);
      assert.equal(writeCalls.length, 1);
      assert.equal(writeCalls[0].relativePath, "b.md");
      assert.equal(writeCalls[0].expectedEtag, "etag-b");

      // Part 2: Fresh mount (zero selfMutateUntilRef window from Part 1 save) ->
      // Expand docs/, edit docs/plan.md (dirty=true), then verify concurrent reloadAll + transient error + explicit NOT_FOUND
      mod.__reset();
      mod.__clearToasts();
      dirtyHistory.length = 0;
      subDocsCallCount = 0;
      subDocsMode = "ok";
      refreshSig = 0;
      render();
      await new Promise((r) => setTimeout(r, 15));
      tree = render();
      const docsRow = findNode(tree, (n) => n.props?.["data-file-path"] === "docs");
      findClickableIn(docsRow).props.onClick({ stopPropagation() {} });
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(subDocsCallCount, 1, "expanding docs/ must invoke subdir list once");
      tree = render();
      const planRow = findNode(tree, (n) => n.props?.["data-file-path"] === "docs/plan.md");
      assert.ok(planRow, "expanded docs/ should show docs/plan.md");
      findClickableIn(planRow).props.onClick({ stopPropagation() {} });
      await new Promise((r) => setTimeout(r, 15));
      tree = render();
      const editPlanBtn = findNode(tree, (n) => n.type === "button" && collectText(n).join("") === "编辑");
      assert.ok(editPlanBtn);
      editPlanBtn.props.onClick();
      tree = render();
      const planTextarea = findNode(tree, (n) => n.type === "textarea");
      assert.ok(planTextarea);
      planTextarea.props.onChange({ target: { value: "unsaved important draft" } });
      tree = render();
      assert.deepEqual(dirtyHistory.at(-1), { dirty: true, filePath: "docs/plan.md" });

      // 2a: Overlapping reloadAll (#1 hangs on docs subdir, #2 supersedes #1) -> stale #1 returning must NOT mark activeDeleted!
      subDocsMode = "hang-first";
      refreshSig = 1;
      render();
      await new Promise((r) => setTimeout(r, 5));
      subDocsMode = "ok";
      refreshSig = 2;
      render();
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(subDocsCallCount, 3, "both overlapping reloadAll calls must have requested docs/");
      firstSubReloadDeferred.resolve({
        workspaceId: "ws-167",
        rootPath: "/ws/167",
        relativePath: "docs",
        entries: [],
        statsPending: false,
        truncated: false,
      });
      await new Promise((r) => setTimeout(r, 15));
      tree = render();
      assert.equal(
        findNode(tree, (n) => n.props?.title === "该文件已在工作区删除"),
        null,
        "stale reload must not mark active file deleted",
      );
      assert.equal(dirtyHistory.at(-1)?.dirty, true, "unsaved draft leave-guard must remain active after concurrent reload");
      const planTaAfterConcurrent = findNode(tree, (n) => n.type === "textarea");
      assert.equal(planTaAfterConcurrent?.props?.value, "unsaved important draft");

      // 2b: Transient non-NOT_FOUND error on docs subdir must NOT mark activeDeleted or drop unsaved draft
      subDocsMode = "transient-error";
      refreshSig = 3;
      render();
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(subDocsCallCount, 4, "transient-error reloadAll must have requested docs/");
      tree = render();
      assert.equal(
        findNode(tree, (n) => n.props?.title === "该文件已在工作区删除"),
        null,
        "transient subdir error must not mark active file deleted",
      );
      assert.equal(dirtyHistory.at(-1)?.dirty, true, "transient subdir error must preserve unsaved draft leave-guard");

      // 2c: Explicit NOT_FOUND on docs subdir while dirty still preserves unsaved draft; once clean it marks deleted
      subDocsMode = "not-found";
      refreshSig = 4;
      render();
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(subDocsCallCount, 5, "not-found dirty reloadAll must have requested docs/");
      tree = render();
      assert.equal(
        findNode(tree, (n) => n.props?.title === "该文件已在工作区删除"),
        null,
        "explicit NOT_FOUND while dirty must not flip activeDeleted",
      );
      assert.equal(dirtyHistory.at(-1)?.dirty, true, "explicit NOT_FOUND must not silently drop unsaved draft");
      assert.equal(findNode(tree, (n) => n.type === "textarea")?.props?.value, "unsaved important draft");

      // Discard draft so editorDirty=false, then explicit NOT_FOUND marks activeDeleted=true
      const discardBtn = findNode(tree, (n) => typeof n.props?.onClick === "function" && collectText(n).join("") === "放弃改动");
      assert.ok(discardBtn);
      discardBtn.props.onClick();
      render();
      refreshSig = 5;
      render();
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(subDocsCallCount, 6, "not-found clean reloadAll must have requested docs/");
      tree = render();
      assert.ok(
        findNode(tree, (n) => n.props?.title === "该文件已在工作区删除"),
        "clean open file in removed directory must mark deleted on explicit NOT_FOUND",
      );
    } finally {
      mod.__reset();
      mod.__clearToasts();
      globalThis.window = prevWindow;
    }
  });

  it("#167 B01 & B08: preserves unsaved draft across same-ID transient rootMissing disconnect/recovery, blocks writes while disconnected or rebound, and does not falsely mark open file deleted when parent listing is truncated", async () => {
    const mod = await loadWorkspaceFilesPaneHarness();
    mod.__reset();
    mod.__clearToasts();

    const prevWindow = globalThis.window;
    const keydownListeners = [];
    globalThis.window = {
      setTimeout,
      clearTimeout,
      addEventListener(type, fn) {
        if (type === "keydown") keydownListeners.push(fn);
      },
      removeEventListener(type, fn) {
        if (type === "keydown") {
          const idx = keydownListeners.indexOf(fn);
          if (idx >= 0) keydownListeners.splice(idx, 1);
        }
      },
    };

    const findNode = (node, pred) => {
      node = drawn(node);
      if (!node || typeof node !== "object") return null;
      if (pred(node)) return node;
      const children = Array.isArray(node.props?.children)
        ? node.props.children
        : node.props?.children !== undefined
          ? [node.props.children]
          : [];
      for (const c of children) {
        const hit = findNode(c, pred);
        if (hit) return hit;
      }
      return null;
    };
    const findClickableIn = (node) => findNode(node, (n) => typeof n.props?.onClick === "function");

    try {
      let rootTruncated = false;
      let planEtag = "etag-plan-v1";
      let planContent = "initial plan content";
      const writeCalls = [];
      const dirtyHistory = [];
      let currentDetail = { id: "ws-b01", name: "ws-b01", rootPath: "/ws/b01", rootMissing: false, repos: [] };
      let refreshSig = 0;

      mod.__setBridge({
        invoke: async (method, params) => {
          if (method === "workspaces.files.list") {
            if (!params.relativePath) {
              return {
                workspaceId: "ws-b01",
                rootPath: currentDetail.rootPath,
                relativePath: "",
                entries: rootTruncated
                  ? []
                  : [{ name: "docs", relativePath: "docs", kind: "dir", size: 64, mtime: "2026-12-24T00:00:00Z" }],
                totalBytes: 64,
                statsPending: false,
                truncated: rootTruncated,
              };
            }
            if (params.relativePath === "docs") {
              return {
                workspaceId: "ws-b01",
                rootPath: currentDetail.rootPath,
                relativePath: "docs",
                entries: [
                  { name: "plan.md", relativePath: "docs/plan.md", kind: "file", size: 20, mtime: "2026-12-24T00:00:00Z" },
                ],
                statsPending: false,
                truncated: false,
              };
            }
          }
          if (method === "workspaces.files.read" && params.relativePath === "docs/plan.md") {
            return {
              workspaceId: "ws-b01",
              relativePath: "docs/plan.md",
              name: "plan.md",
              kind: "text",
              editable: true,
              tooLarge: false,
              isMarkdown: true,
              size: planContent.length,
              mtime: "2026-12-24T00:00:00Z",
              etag: planEtag,
              content: planContent,
            };
          }
          if (method === "workspaces.files.write") {
            writeCalls.push({ ...params });
            return {
              workspaceId: params.workspaceId,
              relativePath: params.relativePath,
              size: params.content.length,
              mtime: "2026-12-24T00:01:00Z",
              etag: "etag-saved",
            };
          }
          return {};
        },
      });

      const render = () => {
        mod.__beginRender();
        const tree = mod.WorkspaceFilesPane({
          active: true,
          detail: currentDetail,
          focusDocsSeq: 0,
          refreshSignal: refreshSig,
          onDirtyChange: (dirty, filePath) => dirtyHistory.push({ dirty, filePath }),
          onGoRebindRoot() {},
          onUnregister() {},
          onWorkspaceChanged() {},
        });
        mod.__flushEffects();
        return tree;
      };

      // Open docs/plan.md (clean) and verify B08: truncated parent listing with successful subdir read must NOT mark activeDeleted
      render();
      await new Promise((r) => setTimeout(r, 15));
      let tree = render();
      const docsRow = findNode(tree, (n) => n.props?.["data-file-path"] === "docs");
      findClickableIn(docsRow).props.onClick({ stopPropagation() {} });
      await new Promise((r) => setTimeout(r, 15));
      tree = render();
      const planRow = findNode(tree, (n) => n.props?.["data-file-path"] === "docs/plan.md");
      findClickableIn(planRow).props.onClick({ stopPropagation() {} });
      await new Promise((r) => setTimeout(r, 15));
      tree = render();

      rootTruncated = true;
      refreshSig = 1;
      render();
      await new Promise((r) => setTimeout(r, 15));
      tree = render();
      assert.equal(
        findNode(tree, (n) => n.props?.title === "该文件已在工作区删除"),
        null,
        "B08: truncated parent listing must not falsely mark open file deleted when subdir succeeded",
      );
      const editBtn = findNode(tree, (n) => n.type === "button" && collectText(n).join("") === "编辑");
      assert.ok(editBtn, "B08: open file must remain editable after truncated parent refresh");

      // Enter edit mode and create unsaved draft
      rootTruncated = false;
      editBtn.props.onClick();
      tree = render();
      const ta = findNode(tree, (n) => n.type === "textarea");
      assert.ok(ta);
      ta.props.onChange({ target: { value: "precious unsaved draft" } });
      tree = render();
      assert.deepEqual(dirtyHistory.at(-1), { dirty: true, filePath: "docs/plan.md" });

      // B01: transient same-ID rootMissing: false -> true -> false
      dirtyHistory.length = 0;
      currentDetail = { ...currentDetail, rootMissing: true };
      tree = render();
      assert.equal(
        dirtyHistory.some((entry) => entry.dirty === false),
        false,
        "B01: transient same-ID rootMissing must NOT drop leave-guard dirty flag",
      );
      // Cmd+S while rootMissing must NOT write
      for (const fn of [...keydownListeners]) {
        fn({ metaKey: true, ctrlKey: false, key: "s", preventDefault() {} });
      }
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(writeCalls.length, 0, "B01: writes must be blocked while rootMissing=true");

      // Recover same rootPath with changed remote etag -> draft preserved, warn toast emitted, never auto-overwritten
      planEtag = "etag-plan-v2";
      planContent = "remote changed while offline";
      currentDetail = { ...currentDetail, rootMissing: false };
      render();
      await new Promise((r) => setTimeout(r, 20));
      tree = render();
      const taRecovered = findNode(tree, (n) => n.type === "textarea");
      assert.ok(taRecovered, "B01: editor must remain open after same-ID root recovery");
      assert.equal(taRecovered.props.value, "precious unsaved draft", "B01: unsaved draft text must survive rootMissing false->true->false");
      assert.equal(
        dirtyHistory.some((entry) => entry.dirty === false),
        false,
        "B01: leave-guard must remain true throughout disconnect and recovery",
      );
      assert.ok(
        mod.__getToasts().some((item) => item.tone === "warn"),
        "B01: changed etag after recovery should warn without auto-overwriting draft",
      );

      // Rebind to a different rootPath while dirty -> must preserve draft AND block direct silent overwrite to new root
      mod.__clearToasts();
      currentDetail = { ...currentDetail, rootMissing: true };
      render();
      currentDetail = { ...currentDetail, rootMissing: false, rootPath: "/ws/b01-rebound" };
      render();
      await new Promise((r) => setTimeout(r, 20));
      tree = render();
      const taRebound = findNode(tree, (n) => n.type === "textarea");
      assert.equal(taRebound?.props?.value, "precious unsaved draft", "B01: rebind must not silently wipe draft");
      const saveBtnRebound = findNode(tree, (n) => typeof n.props?.onClick === "function" && collectText(n).join("") === "保存");
      if (saveBtnRebound) await saveBtnRebound.props.onClick();
      assert.equal(writeCalls.length, 0, "B01: rebound rootPath must not silently overwrite new target without reloading");
    } finally {
      mod.__reset();
      mod.__clearToasts();
      globalThis.window = prevWindow;
    }
  });

  it("CA-02: same-ID rootPath rebind clears cached dirEntries, expandedDirs, batchMode, selectedPaths, and pendingTrash", async () => {
    const mod = await loadWorkspaceFilesPaneHarness();
    const prevWindow = globalThis.window;
    globalThis.window = {
      addEventListener() {},
      removeEventListener() {},
      requestAnimationFrame: (cb) => { cb(); return 1; },
    };

    try {
      let currentDetail = { id: "ws-ca02", name: "ws-ca02", rootPath: "/ws/old-root", rootMissing: false, repos: [] };
      const listCalls = [];

      mod.__setBridge({
        invoke: async (method, params) => {
          if (method === "workspaces.files.list") {
            listCalls.push({ rootPath: currentDetail.rootPath, relativePath: params.relativePath ?? "" });
            if (currentDetail.rootPath === "/ws/old-root") {
              if (!params.relativePath) {
                return {
                  workspaceId: "ws-ca02",
                  rootPath: "/ws/old-root",
                  relativePath: "",
                  entries: [
                    { name: "docs", relativePath: "docs", kind: "dir", size: 64, mtime: "2026-12-24T00:00:00Z" },
                    { name: "README.md", relativePath: "README.md", kind: "file", size: 16, mtime: "2026-12-24T00:00:00Z" },
                  ],
                  totalBytes: 80,
                  statsPending: false,
                  truncated: false,
                };
              }
              if (params.relativePath === "docs") {
                return {
                  workspaceId: "ws-ca02",
                  rootPath: "/ws/old-root",
                  relativePath: "docs",
                  entries: [
                    { name: "old-note.md", relativePath: "docs/old-note.md", kind: "file", size: 24, mtime: "2026-12-24T00:00:00Z" },
                    { name: "keep.md", relativePath: "docs/keep.md", kind: "file", size: 40, mtime: "2026-12-24T00:00:00Z" },
                  ],
                  statsPending: false,
                  truncated: false,
                };
              }
            }
            // New rebound root also has a `docs/` folder with completely different contents!
            if (currentDetail.rootPath === "/ws/new-root") {
              if (!params.relativePath) {
                return {
                  workspaceId: "ws-ca02",
                  rootPath: "/ws/new-root",
                  relativePath: "",
                  entries: [
                    { name: "docs", relativePath: "docs", kind: "dir", size: 200, mtime: "2026-12-24T01:00:00Z" },
                    { name: "fresh.txt", relativePath: "fresh.txt", kind: "file", size: 12, mtime: "2026-12-24T01:00:00Z" },
                  ],
                  totalBytes: 212,
                  statsPending: false,
                  truncated: false,
                };
              }
              if (params.relativePath === "docs") {
                return {
                  workspaceId: "ws-ca02",
                  rootPath: "/ws/new-root",
                  relativePath: "docs",
                  entries: [
                    { name: "prod-secret.md", relativePath: "docs/prod-secret.md", kind: "file", size: 200, mtime: "2026-12-24T01:00:00Z" },
                  ],
                  statsPending: false,
                  truncated: false,
                };
              }
            }
          }
          return {};
        },
      });

      const render = () => {
        mod.__beginRender();
        const tree = mod.WorkspaceFilesPane({
          active: true,
          detail: currentDetail,
          focusDocsSeq: 0,
          refreshSignal: 0,
          onGoRebindRoot() {},
          onUnregister() {},
          onWorkspaceChanged() {},
        });
        mod.__flushEffects();
        return tree;
      };

      // 1. Load old root, expand `docs/`, enter batch mode, select `docs/old-note.md` and open trash confirm dialog
      render();
      await new Promise((r) => setTimeout(r, 15));
      let tree = render();
      const docsRow = findNode(tree, (n) => n.props?.["data-file-path"] === "docs");
      assert.ok(docsRow, "old root should list docs");
      findClickableIn(docsRow).props.onClick({ stopPropagation() {} });
      await new Promise((r) => setTimeout(r, 15));
      tree = render();
      assert.ok(findNode(tree, (n) => n.props?.["data-file-path"] === "docs/old-note.md"), "old docs/old-note.md expanded");

      const batchBtn = findNode(tree, (n) => typeof n.props?.className === "string" && n.props.className.includes("library-files-batch-trigger"));
      assert.ok(batchBtn, "batch mode trigger button exists");
      batchBtn.props.onClick();
      tree = render();
      assert.ok(findNode(tree, (n) => n.props?.["data-batch-bar"] !== undefined), "batch bar visible");

      const oldNoteRow = findNode(tree, (n) => n.props?.["data-file-path"] === "docs/old-note.md");
      findClickableIn(oldNoteRow).props.onClick({ stopPropagation() {} });
      tree = render();
      const trashBtn = findNode(tree, (n) => typeof n.props?.className === "string" && n.props.className.includes("sp-button--danger"));
      assert.ok(trashBtn && !trashBtn.props.disabled, "trash button enabled for selected old file");
      trashBtn.props.onClick();
      tree = render();
      const confirmBefore = findNode(tree, (n) => n.type?.name?.startsWith("WorkspaceFilesConfirmDialogs"));
      assert.deepEqual(confirmBefore?.props?.pendingTrash?.paths, ["docs/old-note.md"]);

      // 2. Rebind same workspace ID to `/ws/new-root`
      listCalls.length = 0;
      currentDetail = { ...currentDetail, rootPath: "/ws/new-root" };
      render();
      await new Promise((r) => setTimeout(r, 20));
      tree = render();

      // Must reload only new root (not stale expanded `docs` subdir)
      assert.deepEqual(
        listCalls,
        [{ rootPath: "/ws/new-root", relativePath: "" }],
        "CA-02: rebind must reload only new root without reusing old expanded subdirs",
      );
      assert.equal(
        findNode(tree, (n) => n.props?.["data-file-path"] === "docs/old-note.md"),
        null,
        "CA-02: stale old-root subdir entry must be cleared after rebind",
      );
      assert.ok(
        findNode(tree, (n) => n.props?.["data-file-path"] === "fresh.txt"),
        "CA-02: new root entries must be loaded",
      );
      assert.equal(
        findNode(tree, (n) => n.props?.["data-batch-bar"] !== undefined),
        null,
        "CA-02: batchMode must be cleared on rebind",
      );
      const confirmAfter = findNode(tree, (n) => n.type?.name?.startsWith("WorkspaceFilesConfirmDialogs"));
      assert.equal(
        confirmAfter?.props?.pendingTrash,
        null,
        "CA-02: pendingTrash confirmation dialog must be closed on rebind",
      );

      // Re-entering batch mode on the new root must have 0 residual selections (never collapse stale selection into `docs/`!)
      const batchBtnAfter = findNode(tree, (n) => typeof n.props?.className === "string" && n.props.className.includes("library-files-batch-trigger"));
      batchBtnAfter.props.onClick();
      tree = render();
      const batchBarAfter = findNode(tree, (n) => n.props?.["data-batch-bar"] !== undefined);
      const batchBarText = collectText(batchBarAfter).join(" ");
      assert.ok(
        !batchBarText.includes("已选"),
        `CA-02: selectedPaths must be 0 after rebind, got batch bar text: ${batchBarText}`,
      );
      const trashBtnAfter = findNode(tree, (n) => typeof n.props?.className === "string" && n.props.className.includes("sp-button--danger"));
      assert.equal(trashBtnAfter?.props?.disabled, true, "CA-02: trash button must be disabled with 0 selections after rebind");
    } finally {
      mod.__reset();
      mod.__clearToasts();
      globalThis.window = prevWindow;
    }
  });

  it("B01 (CA-02 rework): rebind discards stale pendingDiscard trash callback, blocks viewer trash on rebound draft, and preserves #167 unsaved draft", async () => {
    const mod = await loadWorkspaceFilesPaneHarness();
    const prevWindow = globalThis.window;
    globalThis.window = {
      addEventListener() {},
      removeEventListener() {},
      requestAnimationFrame: (cb) => { cb(); return 1; },
    };

    try {
      let currentDetail = { id: "ws-b01-trash", name: "ws-b01-trash", rootPath: "/ws/old", rootMissing: false, repos: [] };
      const trashCalls = [];

      mod.__setBridge({
        invoke: async (method, params) => {
          if (method === "workspaces.files.list") {
            return {
              workspaceId: "ws-b01-trash",
              rootPath: currentDetail.rootPath,
              relativePath: "",
              entries: [
                { name: "note.md", relativePath: "note.md", kind: "file", size: 16, mtime: "2026-12-24T00:00:00Z" },
              ],
              totalBytes: 16,
              statsPending: false,
              truncated: false,
            };
          }
          if (method === "workspaces.files.read" && params.relativePath === "note.md") {
            return {
              workspaceId: "ws-b01-trash",
              relativePath: "note.md",
              name: "note.md",
              kind: "text",
              editable: true,
              tooLarge: false,
              isMarkdown: true,
              size: 16,
              mtime: "2026-12-24T00:00:00Z",
              etag: "etag-old-1",
              content: "old root note",
            };
          }
          if (method === "workspaces.files.trash") {
            trashCalls.push({ rootPath: currentDetail.rootPath, ...params });
            return { trashed: params.paths, skipped: [], freedBytes: 16, prunedRepoIds: [] };
          }
          return {};
        },
      });

      const render = () => {
        mod.__beginRender();
        const tree = mod.WorkspaceFilesPane({
          active: true,
          detail: currentDetail,
          focusDocsSeq: 0,
          refreshSignal: 0,
          onGoRebindRoot() {},
          onUnregister() {},
          onWorkspaceChanged() {},
        });
        mod.__flushEffects();
        return tree;
      };

      // Sequence 1: Edit note.md unsaved, click viewer trash (opens pendingDiscard), then rebind rootPath -> pendingDiscard must be cleared & 0 trash RPCs
      render();
      await new Promise((r) => setTimeout(r, 15));
      let tree = render();
      const noteRow = findNode(tree, (n) => n.props?.["data-file-path"] === "note.md");
      findClickableIn(noteRow).props.onClick({ stopPropagation() {} });
      await new Promise((r) => setTimeout(r, 15));
      tree = render();
      const editBtn = findNode(tree, (n) => n.type === "button" && collectText(n).join("") === "编辑");
      editBtn.props.onClick();
      tree = render();
      const ta = findNode(tree, (n) => n.type === "textarea");
      ta.props.onChange({ target: { value: "unsaved old-root draft" } });
      tree = render();

      const viewerTrashBtn = findNode(
        tree,
        (n) => typeof n.props?.className === "string" && n.props.className.includes("sp-button--danger") && collectText(n).join("") === "移入废纸篓",
      );
      assert.ok(viewerTrashBtn && !viewerTrashBtn.props.disabled, "viewer trash enabled before rebind");
      viewerTrashBtn.props.onClick();
      tree = render();
      const dialogsBefore = findNode(tree, (n) => n.type?.name?.startsWith("WorkspaceFilesConfirmDialogs"));
      assert.ok(dialogsBefore?.props?.pendingDiscard, "pendingDiscard dialog opened before rebind");

      // Rebind to /ws/new while pendingDiscard is open
      currentDetail = { ...currentDetail, rootPath: "/ws/new" };
      render();
      await new Promise((r) => setTimeout(r, 20));
      tree = render();

      // #167 unsaved draft MUST stay intact, while stale pendingDiscard MUST be cleared!
      assert.equal(findNode(tree, (n) => n.type === "textarea")?.props?.value, "unsaved old-root draft", "#167 draft must survive rebind");
      const dialogsAfter = findNode(tree, (n) => n.type?.name?.startsWith("WorkspaceFilesConfirmDialogs"));
      assert.equal(dialogsAfter?.props?.pendingDiscard, null, "B01: pendingDiscard carrying stale trash callback must be cleared on rebind");
      assert.equal(dialogsAfter?.props?.pendingTrash, null, "B01: pendingTrash must remain null after rebind");

      // Sequence 2: Clicking viewer trash on the rebound stale draft MUST be disabled & ignored (0 trash RPCs)
      const viewerTrashAfter = findNode(
        tree,
        (n) => typeof n.props?.className === "string" && n.props.className.includes("sp-button--danger") && collectText(n).join("") === "移入废纸篓",
      );
      assert.equal(viewerTrashAfter?.props?.disabled, true, "B01: viewer trash button must be disabled when open file belongs to previous root");
      viewerTrashAfter?.props?.onClick?.();
      tree = render();
      const dialogsAfterClick = findNode(tree, (n) => n.type?.name?.startsWith("WorkspaceFilesConfirmDialogs"));
      assert.equal(dialogsAfterClick?.props?.pendingDiscard, null, "B01: clicking stale viewer trash must not reopen pendingDiscard");
      assert.equal(dialogsAfterClick?.props?.pendingTrash, null, "B01: clicking stale viewer trash must not open pendingTrash");
      assert.equal(trashCalls.length, 0, "B01: zero trash RPCs may be sent against rebound root");
    } finally {
      mod.__reset();
      mod.__clearToasts();
      globalThis.window = prevWindow;
    }
  });
});
