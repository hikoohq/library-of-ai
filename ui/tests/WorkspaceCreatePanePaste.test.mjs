import { getReactProps, installFakeDom } from "@hikoo-core/ai-weaver-ui/testing/dom";
import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

function installMinimalDom(t) {
  const { document, window: win, restore } = installFakeDom();
  win.matchMedia = () => ({ matches: true, addEventListener() {}, removeEventListener() {} });
  win.requestAnimationFrame = (cb) => { cb(0); return 1; };
  win.cancelAnimationFrame = () => {};
  globalThis.requestAnimationFrame = win.requestAnimationFrame;
  globalThis.cancelAnimationFrame = win.cancelAnimationFrame;
  t.after(restore);
  return { document };
}

function reactProps(el) {
  return getReactProps(el) ?? {};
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

async function setupWorkspaceCreateHarness(t) {
  const tmpRoot = await mkdtemp(join(tmpdir(), "lib-ws-create-"));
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

  async function renderPane(calls, { onInspect, chooseDirectory } = {}) {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const bridge = {
      pluginId: "hikoo.library-of-ai",
      homeDir: realDir,
      platform: process.platform,
      getPreferences: async () => ({ locale: "zh-CN", theme: "day", density: "compact", motion: "reduced", sound: false }),
      onPreferencesChange: () => () => {},
      onEvent: () => () => {},
      ...(chooseDirectory ? { chooseDirectory } : {}),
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
              suggestedName: p.split("/").pop() || "real-repo",
              isGitRepo: true,
              relation: "standalone",
            })),
            warnings: [],
            errors: [],
          };
        }
        if (method === "workspaces.create") {
          return { id: "ws-created", rootPath: join(params.storageParentDir ?? realDir, "ws-created") };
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

  return { realDir, act, renderPane };
}

test("F-12 (library-of-ai): pasting target path without pressing Enter submits target after inspectTargets, and handles error/blank/existing anti-cases", async (t) => {
  const { realDir, act, renderPane } = await setupWorkspaceCreateHarness(t);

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
});

test("F-03 (library-of-ai): removing last in-place target resets targetMode to isolated-copy while preserving storageParentDir", async (t) => {
  const { realDir, act, renderPane } = await setupWorkspaceCreateHarness(t);
  const dirA = join(realDir, "repo-a");
  const dirB = join(realDir, "repo-b");
  const customStorage = join(realDir, "custom-storage");

  // Case 1: Set custom storageParentDir, add dirA, switch to in-place, remove dirA, paste dirB without Enter and submit
  {
    const calls = [];
    const pane = await renderPane(calls, { chooseDirectory: async () => customStorage });
    try {
      const changeStorageBtn = pane.container.findAll((el) => el.getAttribute("data-action") === "change-workspace-storage")[0];
      assert.ok(changeStorageBtn);
      await act(async () => { click(changeStorageBtn); await flush(); });

      const targetInput = pane.container.findAll((el) => el.className.includes("sp-wstargets-add-input"))[0];
      const addBtn = pane.container.findAll((el) => el.getAttribute("data-action") === "add-workspace-target")[0];
      await act(async () => { setInput(targetInput, dirA); });
      await act(async () => { click(addBtn); await flush(); });

      const inPlaceBtn = pane.container.findAll((el) => el.getAttribute("data-ws-target-mode") === "in-place")[0];
      assert.ok(inPlaceBtn);
      await act(async () => { click(inPlaceBtn); await flush(); });

      const removeBtn = pane.container.findAll((el) => el.className.includes("sp-wstargets-remove"))[0];
      assert.ok(removeBtn);
      await act(async () => { click(removeBtn); await flush(); });

      await act(async () => { pasteInput(targetInput, dirB); });
      const nameInput = pane.container.findAll((el) => el.tagName === "INPUT" && el.name === "name")[0];
      await act(async () => { setInput(nameInput, "Repo B Clean"); });
      const saveBtn = pane.container.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("创建工作区"))[0];
      await act(async () => { click(saveBtn); await flush(); });

      const inspectCalls = calls.filter((c) => c.method === "workspaces.inspectTargets");
      const createCalls = calls.filter((c) => c.method === "workspaces.create");
      assert.equal(inspectCalls.at(-1)?.params.mode, "isolated-copy");
      assert.equal(inspectCalls.at(-1)?.params.storageParentDir, customStorage);
      assert.equal(createCalls.length, 1);
      assert.equal(createCalls[0].params.targetMode, "isolated-copy");
      assert.equal(createCalls[0].params.storageParentDir, customStorage);
      assert.deepEqual(createCalls[0].params.targets, [{ sourcePath: dirB }]);
    } finally {
      await pane.unmount();
    }
  }

  // Case 2 (Regression): Explicitly adding dirB and choosing in-place still submits in-place without storageParentDir
  {
    const calls = [];
    const pane = await renderPane(calls, { chooseDirectory: async () => customStorage });
    try {
      const targetInput = pane.container.findAll((el) => el.className.includes("sp-wstargets-add-input"))[0];
      const addBtn = pane.container.findAll((el) => el.getAttribute("data-action") === "add-workspace-target")[0];
      await act(async () => { setInput(targetInput, dirB); });
      await act(async () => { click(addBtn); await flush(); });

      const inPlaceBtn = pane.container.findAll((el) => el.getAttribute("data-ws-target-mode") === "in-place")[0];
      assert.ok(inPlaceBtn);
      await act(async () => { click(inPlaceBtn); await flush(); });

      const nameInput = pane.container.findAll((el) => el.tagName === "INPUT" && el.name === "name")[0];
      await act(async () => { setInput(nameInput, "Repo B InPlace"); });
      const saveBtn = pane.container.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("创建工作区"))[0];
      await act(async () => { click(saveBtn); await flush(); });

      const createCalls = calls.filter((c) => c.method === "workspaces.create");
      assert.equal(createCalls.length, 1);
      assert.equal(createCalls[0].params.targetMode, "in-place");
      assert.equal(createCalls[0].params.storageParentDir, undefined);
      assert.deepEqual(createCalls[0].params.targets, [{ sourcePath: dirB }]);
    } finally {
      await pane.unmount();
    }
  }
});
