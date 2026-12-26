import assert from "node:assert/strict";
import { dirname, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { build as esbuild } from "esbuild";

const UI_SRC_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../src");

async function loadW4LibraryUiHarness() {
  const plugin = {
    name: "w4-library-ui-stub",
    setup(b) {
      b.onResolve({ filter: /^react(?:-dom)?(?:\/.*)?$/ }, (args) => ({
        path: args.path,
        namespace: "react-stub",
      }));
      b.onLoad({ filter: /.*/, namespace: "react-stub" }, () => ({
        contents: [
          "let slots = [];",
          "let idx = 0;",
          "let cleanups = [];",
          "export function __reset() { slots = []; idx = 0; cleanups = []; }",
          "export function __beginRender() { idx = 0; }",
          "const depsChanged = (a, b) => !a || !b || a.length !== b.length || a.some((v, i) => !Object.is(v, b[i]));",
          "export const createElement = (type, props, ...children) => ({ type, props: { ...(props ?? {}), children: children.length <= 1 ? children[0] : children } });",
          "export const jsx = (type, props) => ({ type, props: props ?? {} });",
          "export const jsxs = jsx;",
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
          "export function useEffect(fn) {",
          "  const res = fn();",
          "  if (typeof res === 'function') cleanups.push(res);",
          "}",
          "export function useMemo(fn, deps) {",
          "  const i = idx++;",
          "  const prev = slots[i];",
          "  if (!prev || depsChanged(prev.deps, deps)) slots[i] = { deps, value: fn() };",
          "  return slots[i].value;",
          "}",
          "export function useCallback(fn, deps) { return useMemo(() => fn, deps); }",
          "export function useId() { return 'w4-ui-test'; }",
          "export default { createElement, Fragment, memo, useState, useRef, useEffect, useMemo, useCallback, useId };",
        ].join("\n"),
        loader: "js",
      }));
      b.onResolve({ filter: /^@hikoo-core\/ai-weaver-ui\/react$/ }, () => ({
        path: "weaver-react-stub",
        namespace: "weaver-stub",
      }));
      b.onLoad({ filter: /.*/, namespace: "weaver-stub" }, () => ({
        contents: [
          "let currentLocale = 'zh-CN';",
          "export function __setLocale(l) { currentLocale = l; }",
          "export function useUiLocale() { return currentLocale; }",
          "export const getUiLocale = () => currentLocale;",
          "export function useUiBridge() { return null; }",
          "export function usePaperToast() { return { push() {} }; }",
          "export const ActionableErrorNotice = 'ActionableErrorNotice';",
          "export const Button = 'Button';",
          "export const ConfigSectionCard = 'ConfigSectionCard';",
          "export const ConfirmDialog = 'ConfirmDialog';",
          "export const DirectoryPickerField = 'DirectoryPickerField';",
          "export const EmptyState = 'EmptyState';",
          "export const Field = 'Field';",
          "export const HelpTip = 'HelpTip';",
          "export const LightDialog = 'LightDialog';",
          "export const Notice = 'Notice';",
          "export const PaperSegmented = 'PaperSegmented';",
          "export const Select = 'Select';",
          "export const StatusBadge = 'StatusBadge';",
          "export const focusFormField = () => {};",
          "export const formatVortexError = (e) => String(e?.message ?? e ?? '');",
          "export const supportsTuiLaunch = () => true;",
          "export const supportsTuiResume = () => true;",
          "export const tuiLaunchUnsupportedHint = () => '';",
        ].join("\n"),
        loader: "js",
      }));
    },
  };

  const built = await esbuild({
    stdin: {
      contents: [
        'import * as ReactStub from "react";',
        'import * as WeaverStub from "@hikoo-core/ai-weaver-ui/react";',
        'import { i18n } from "@hikoo-core/ai-weaver-ui";',
        'import { WorkspaceSandboxCard } from "./components/WorkspaceSandboxCard.tsx";',
        'import { WorkspaceCleanupPanel } from "./components/WorkspaceCleanupPanel.tsx";',
        'import { WorkspaceFilesConfirmDialogs } from "./components/WorkspaceFilesConfirmDialogs.tsx";',
        'import { errorText, localizeWorkspaceReason, resolveWorkspaceSandboxDraft } from "./library-types.ts";',
        'export { ReactStub, WeaverStub, i18n, WorkspaceSandboxCard, WorkspaceCleanupPanel, WorkspaceFilesConfirmDialogs, errorText, localizeWorkspaceReason, resolveWorkspaceSandboxDraft };',
      ].join("\n"),
      resolveDir: UI_SRC_DIR,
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
}

function collectText(node) {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(collectText).join(" ");
  if (typeof node === "object") {
    const parts = [];
    if (typeof node.props?.text === "string") parts.push(node.props.text);
    else if (node.props?.text && typeof node.props.text === "object") parts.push(collectText(node.props.text));
    if (typeof node.props?.title === "string") parts.push(node.props.title);
    if (typeof node.props?.label === "string") parts.push(node.props.label);
    if (node.props?.children !== undefined) parts.push(collectText(node.props.children));
    if (Array.isArray(node.children)) parts.push(collectText(node.children));
    return parts.filter(Boolean).join(" ");
  }
  return "";
}

function findAll(node, predicate) {
  const out = [];
  const walk = (cur) => {
    if (!cur || typeof cur !== "object") return;
    if (Array.isArray(cur)) {
      for (const item of cur) walk(item);
      return;
    }
    if (predicate(cur)) out.push(cur);
    if (cur.props?.children !== undefined) walk(cur.props.children);
    if (cur.props?.text && typeof cur.props.text === "object") walk(cur.props.text);
    if (Array.isArray(cur.children)) walk(cur.children);
  };
  walk(node);
  return out;
}

describe("Wave 4 library-of-ai UI regressions (W4-02/28/30/31/32)", () => {
  it("W4-02: clears extraWritePaths when switching out of workspace-plus and during draft normalization/flush", async () => {
    const mod = await loadW4LibraryUiHarness();
    const prevLocale = mod.i18n.get();
    try {
      mod.i18n.set("zh-CN");
      mod.WeaverStub.__setLocale("zh-CN");

      assert.deepEqual(
        mod.resolveWorkspaceSandboxDraft({
          fileScope: "workspace",
          extraWritePaths: ["/Volumes/Offline/cache"],
        }).extraWritePaths,
        [],
      );
      assert.deepEqual(
        mod.resolveWorkspaceSandboxDraft({
          fileScope: "workspace-plus",
          extraWritePaths: ["/Volumes/Disk/cache"],
        }).extraWritePaths,
        ["/Volumes/Disk/cache"],
      );

      mod.ReactStub.__reset();
      mod.ReactStub.__beginRender();
      const patches = [];
      const flushRef = { current: null };
      const tree = mod.WorkspaceSandboxCard({
        detail: { id: "ws-w4", name: "W4", rootPath: "/tmp/ws-w4", rootMissing: false },
        inspectLoading: false,
        inspectError: null,
        draft: {
          fileScope: "workspace-plus",
          extraWritePaths: ["/Volumes/OfflineDisk/cache"],
          localPortMode: "restricted",
          allowedLocalPorts: [],
          egressMode: null,
          allowedDomains: [],
        },
        dirty: false,
        onPatchDraft: (patch) => patches.push(patch),
        flushPendingRef: flushRef,
      });
      const fileScopeSegmented = findAll(tree, (v) => v.type === "PaperSegmented")[0];
      assert.ok(fileScopeSegmented, "expected fileScope PaperSegmented");
      fileScopeSegmented.props.onChange("workspace");
      fileScopeSegmented.props.onChange("full-machine");
      assert.deepEqual(patches[0], { fileScope: "workspace", extraWritePaths: [] });
      assert.deepEqual(patches[1], { fileScope: "full-machine", extraWritePaths: [] });

      // Flush on non-workspace-plus draft still enforces empty extraWritePaths
      mod.ReactStub.__reset();
      mod.ReactStub.__beginRender();
      const staleFlushRef = { current: null };
      mod.WorkspaceSandboxCard({
        detail: { id: "ws-w4", name: "W4", rootPath: "/tmp/ws-w4", rootMissing: false },
        inspectLoading: false,
        inspectError: null,
        draft: {
          fileScope: "workspace",
          extraWritePaths: ["/Volumes/OfflineDisk/stale"],
          localPortMode: "restricted",
          allowedLocalPorts: [],
          egressMode: null,
          allowedDomains: [],
        },
        dirty: true,
        onPatchDraft: () => {},
        flushPendingRef: staleFlushRef,
      });
      assert.ok(staleFlushRef.current);
      const flushed = staleFlushRef.current();
      assert.equal(flushed.ok, true);
      assert.deepEqual(flushed.sandbox.extraWritePaths, []);
    } finally {
      mod.i18n.set(prevLocale);
    }
  });

  it("W4-28/30/31/32: renders Git Stash risk without mounted-repo fallback and localizes new errors & reason codes in zh-CN & en", async () => {
    const mod = await loadW4LibraryUiHarness();
    const prevLocale = mod.i18n.get();
    try {
      const stashInspect = {
        rootPath: "/tmp/ws-w4",
        planRevision: "rev-1",
        hasBoundGroup: false,
        activeSessionCount: 0,
        activeSessions: [],
        relayActive: false,
        historianRunning: false,
        reclaimableBytes: 1024,
        totalBytes: 1024,
        tmpLink: { path: "/tmp/link", exists: false, valid: false },
        externWorktrees: [],
        sandbox: { supported: true, enabled: true, defaultWritePaths: [], extraWritePaths: [], cacheWritePaths: [] },
        categories: [
          {
            id: "clonedRepos",
            bytes: 1024,
            itemCount: 1,
            items: [
              {
                id: "repo-stash",
                categoryId: "clonedRepos",
                label: "repos/app",
                relativePath: "repos/app",
                bytes: 1024,
                defaultChecked: false,
                selectable: true,
                requiresConfirm: true,
                risk: {
                  kind: "dirty_git",
                  branch: "main",
                  dirtyCount: 0,
                  unpushedCount: 0,
                  hasUpstream: true,
                  hasStash: true,
                },
                affectedRepos: [
                  {
                    relativePath: "repos/app",
                    name: "app",
                    branch: "main",
                    dirtyCount: 0,
                    unpushedCount: 0,
                    hasUpstream: true,
                    hasStash: true,
                  },
                ],
              },
            ],
          },
        ],
      };

      const renderCleanupAndDialogs = () => {
        mod.ReactStub.__reset();
        const cleanupProps = {
          detail: { id: "ws-w4", name: "W4", rootPath: "/tmp/ws-w4", rootMissing: false },
          inspect: stashInspect,
          loading: false,
          error: null,
          onRefreshInspect: () => {},
          onAfterCleanup: () => {},
          onCleaned: () => {},
          onUnregister: () => {},
          onStatus: () => {},
        };
        mod.ReactStub.__beginRender();
        let cleanupTree = mod.WorkspaceCleanupPanel(cleanupProps);
        const toggleBtn = findAll(cleanupTree, (v) => v.type === "Button" && v.props?.["aria-expanded"] === false)[0];
        assert.ok(toggleBtn, "expected detailsOpen toggle button");
        toggleBtn.props.onClick();
        mod.ReactStub.__beginRender();
        cleanupTree = mod.WorkspaceCleanupPanel(cleanupProps);
        const listText = collectText(cleanupTree);
        const checkbox = findAll(cleanupTree, (v) => v.type === "input" && v.props?.type === "checkbox")[0];
        assert.ok(checkbox, "expected risky item checkbox");
        checkbox.props.onChange({ target: { checked: true } });
        mod.ReactStub.__beginRender();
        cleanupTree = mod.WorkspaceCleanupPanel(cleanupProps);
        const confirmDialogNode = findAll(cleanupTree, (v) => v.type === "LightDialog")[0];
        assert.ok(confirmDialogNode, "expected confirm LightDialog");
        const confirmText = collectText(confirmDialogNode);

        const dialogTree = mod.WorkspaceFilesConfirmDialogs({
          pendingDiscard: null,
          pendingTrash: {
            paths: ["repos/app"],
            dirtyConfirm: {
              code: "GIT_DIRTY_CONFIRM_REQUIRED",
              confirmToken: "tok-1",
              dirtyRepos: [
                {
                  relativePath: "repos/app",
                  name: "app",
                  branch: "main",
                  dirtyCount: 0,
                  unpushedCount: 0,
                  hasUpstream: true,
                  hasStash: true,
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
        });
        return { listText, confirmText, dialogText: collectText(dialogTree) };
      };

      mod.i18n.set("zh-CN");
      mod.WeaverStub.__setLocale("zh-CN");
      const zhRendered = renderCleanupAndDialogs();
      assert.match(zhRendered.listText, /存在未清理的 Git Stash 暂存/);
      assert.doesNotMatch(zhRendered.listText, /手动挂载仓/);
      assert.match(zhRendered.confirmText, /存在未清理的 Git Stash 暂存/);
      assert.doesNotMatch(zhRendered.confirmText, /手动挂载仓/);
      assert.match(zhRendered.dialogText, /存在未清理的 Git Stash 暂存/);
      assert.match(mod.errorText({ details: { code: "TARGET_GIT_POINTER" } }), /Git 工作树或子模块/);
      assert.match(mod.errorText({ details: { code: "REPO_WORKTREE_COMMON_DIR_MISMATCH", repoId: "app" } }), /仓库「app」.*旧仓库的工作树/);
      assert.match(mod.localizeWorkspaceReason("MEMBER_WORKDIR"), /专属工作目录/);

      mod.i18n.set("en");
      mod.WeaverStub.__setLocale("en");
      const enRendered = renderCleanupAndDialogs();
      assert.match(enRendered.listText, /Unapplied Git stash entries/);
      assert.match(enRendered.confirmText, /Unapplied Git stash entries/);
      assert.match(enRendered.dialogText, /Unapplied Git stash entries/);
      assert.match(mod.errorText({ details: { code: "TARGET_GIT_POINTER" } }), /linked to an external repository/i);
      assert.match(mod.errorText({ details: { code: "REPO_WORKTREE_COMMON_DIR_MISMATCH", repoId: "app" } }), /repository “app”.*previous repository/i);
      assert.match(mod.localizeWorkspaceReason("MEMBER_WORKDIR"), /working directory/i);
    } finally {
      mod.i18n.set(prevLocale);
    }
  });
});
