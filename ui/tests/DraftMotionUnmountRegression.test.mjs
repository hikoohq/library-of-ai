import { getReactProps, installFakeDom } from "@hikoo-core/ai-weaver-ui/testing/dom";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

function installMinimalDom(t, formShellClass) {
  const { document, container, restore } = installFakeDom();
  container.remove();
  const animateCalls = [];
  const noop = () => {};
  const decorate = (el) => {
    el.hasClass = (name) => el.classList.contains(name);
    el.getBoundingClientRect = () => {
      if (el.hasClass("sld-list-panel")) return { top: 40, left: 10, bottom: 540, right: 330, width: 320, height: 500 };
      if (el.hasClass("paper-cardlist-cell")) return { top: 120, left: 20, bottom: 176, right: 320, width: 300, height: 56 };
      if (el.hasClass(formShellClass)) return { top: 80, left: 360, bottom: 520, right: 960, width: 600, height: 440 };
      return { top: 0, left: 0, bottom: 40, right: 200, width: 200, height: 40 };
    };
    el.animate = (keyframes, options) => {
      let resolve;
      const finished = new Promise((res) => { resolve = res; });
      const entry = { el, keyframes, options, resolve };
      animateCalls.push(entry);
      return { finished, cancel: noop };
    };
    return el;
  };
  const origCreate = document.createElement.bind(document);
  const origCreateNS = document.createElementNS.bind(document);
  document.createElement = (tag) => decorate(origCreate(tag));
  document.createElementNS = (ns, tag) => decorate(origCreateNS(ns, tag));
  t.after(restore);
  return { document, animateCalls };
}

function reactProps(el) {
  return getReactProps(el) ?? {};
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
