import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { build as esbuild } from "esbuild";

function walkElements(node, visit) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) walkElements(item, visit);
    return;
  }
  visit(node);
  if (node.props && node.props.children !== undefined) walkElements(node.props.children, visit);
}

function findElements(root, predicate) {
  const out = [];
  walkElements(root, (el) => {
    if (predicate(el)) out.push(el);
  });
  return out;
}

async function loadSandboxCard() {
  const resolveDir = fileURLToPath(new URL("../src", import.meta.url));
  const plugin = {
    name: "stub",
    setup(b) {
      b.onResolve({ filter: /^react(?:-dom)?(?:\/.*)?$/ }, (args) => ({ path: args.path, namespace: "react-stub" }));
      b.onLoad({ filter: /.*/, namespace: "react-stub" }, () => ({
        contents: [
          "let slots = []; let idx = 0;",
          "export function __reset() { slots = []; idx = 0; }",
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
          "export function useEffect() {}",
          "export function useMemo(fn, deps) { const i = idx++; const prev = slots[i]; if (!prev || depsChanged(prev.deps, deps)) slots[i] = { deps, value: fn() }; return slots[i].value; }",
          "export function useCallback(fn, deps) { return useMemo(() => fn, deps); }",
          "export function useId() { return 'w3-25-test'; }",
          "export default { createElement, Fragment, memo, useState, useEffect, useMemo, useCallback, useId };",
        ].join("\n"),
        loader: "js",
      }));
      b.onResolve({ filter: /^@hikoo-core\/ai-weaver-ui\/react$/ }, () => ({ path: "weaver", namespace: "weaver-stub" }));
      b.onLoad({ filter: /.*/, namespace: "weaver-stub" }, () => ({
        contents: [
          "export function useUiLocale() { return 'zh-CN'; }",
          "export const Button = 'Button';",
          "export const ConfigSectionCard = 'ConfigSectionCard';",
          "export const DirectoryPickerField = 'DirectoryPickerField';",
          "export const Field = 'Field';",
          "export const HelpTip = 'HelpTip';",
          "export const Notice = 'Notice';",
          "export const PaperSegmented = 'PaperSegmented';",
          "export const Select = 'Select';",
          "export const StatusBadge = 'StatusBadge';",
          "export const focusFormField = () => {};",
          "export const formatVortexError = (e) => String(e ?? '');",
        ].join("\n"),
        loader: "js",
      }));
    },
  };

  const built = await esbuild({
    stdin: {
      contents: [
        "import * as ReactStub from 'react';",
        "import { WorkspaceSandboxCard } from './components/WorkspaceSandboxCard.tsx';",
        "export { ReactStub, WorkspaceSandboxCard };",
      ].join("\n"),
      resolveDir,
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

describe("W3-25 WorkspaceSandboxCard directory Enter isolation (real host path)", () => {
  it("removes outer wrapper onKeyDown hijack and delegates Enter solely to DirectoryPickerField.onEnter", async () => {
    const realDir = mkdtempSync(join(tmpdir(), "hikoo-w3-25-ws-"));
    try {
      const { ReactStub, WorkspaceSandboxCard } = await loadSandboxCard();
      ReactStub.__reset();
      const patches = [];
      let draft = {
        fileScope: "workspace-plus",
        extraWritePaths: [],
        localPortMode: "restricted",
        allowedLocalPorts: [],
        egressMode: null,
        allowedDomains: [],
      };
      const render = () => {
        ReactStub.__beginRender();
        return WorkspaceSandboxCard({
          detail: { id: "ws-w3-25", name: "W3-25", root: realDir, rootMissing: false },
          sandboxInspect: { supported: true, enabled: true, defaultWritePaths: [realDir], extraWritePaths: [], cacheWritePaths: [] },
          inspectLoading: false,
          inspectError: null,
          draft,
          dirty: false,
          embedded: true,
          onPatchDraft: (patch) => {
            patches.push(patch);
            draft = { ...draft, ...patch };
          },
        });
      };

      const tree1 = render();
      const wrapper = findElements(tree1, (el) => el.props?.className === "library-sandbox-add-picker")[0];
      assert.ok(wrapper, "expected .library-sandbox-add-picker wrapper");
      assert.equal(
        wrapper.props.onKeyDown,
        undefined,
        "W3-25: wrapper div must NOT capture bubbling Enter from Choose Directory button",
      );

      const picker = findElements(tree1, (el) => el.type === "DirectoryPickerField")[0];
      assert.ok(picker, "expected DirectoryPickerField");
      assert.equal(typeof picker.props.onEnter, "function", "W3-25: must wire onEnter directly to DirectoryPickerField");

      // Simulate typing real host path and hitting Enter inside the <input> -> adds realDir
      picker.props.onChange(realDir);
      const tree2 = render();
      const picker2 = findElements(tree2, (el) => el.type === "DirectoryPickerField")[0];
      picker2.props.onEnter(realDir);
      assert.deepEqual(draft.extraWritePaths, [realDir]);
    } finally {
      rmSync(realDir, { recursive: true, force: true });
    }
  });
});
