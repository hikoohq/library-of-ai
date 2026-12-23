import assert from "node:assert/strict";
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
  if (node.props && node.props.children !== undefined) {
    walkElements(node.props.children, visit);
  }
  if (Array.isArray(node.children)) {
    walkElements(node.children, visit);
  }
}

function collectText(node) {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(collectText).join(" ");
  if (typeof node === "object") {
    const parts = [];
    if (typeof node.props?.text === "string") parts.push(node.props.text);
    if (typeof node.props?.title === "string") parts.push(node.props.title);
    if (typeof node.props?.label === "string") parts.push(node.props.label);
    if (node.props?.children !== undefined) parts.push(collectText(node.props.children));
    if (Array.isArray(node.children)) parts.push(collectText(node.children));
    return parts.filter(Boolean).join(" ");
  }
  return "";
}

function findElements(root, predicate) {
  const out = [];
  walkElements(root, (el) => {
    if (predicate(el)) out.push(el);
  });
  return out;
}

async function loadSandboxCardHarness() {
  const resolveDir = fileURLToPath(new URL("../src", import.meta.url));
  const plugin = {
    name: "virtual-react-and-weaver-stub",
    setup(b) {
      b.onResolve({ filter: /^react(?:-dom)?(?:\/.*)?$/ }, (args) => ({
        path: args.path,
        namespace: "react-stub",
      }));
      b.onLoad({ filter: /.*/, namespace: "react-stub" }, () => ({
        contents: [
          "let slots = [];",
          "let idx = 0;",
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
          "export function useMemo(fn, deps) {",
          "  const i = idx++;",
          "  const prev = slots[i];",
          "  if (!prev || depsChanged(prev.deps, deps)) slots[i] = { deps, value: fn() };",
          "  return slots[i].value;",
          "}",
          "export function useCallback(fn, deps) { return useMemo(() => fn, deps); }",
          "export function useId() { return 'sandbox-test'; }",
          "export default { createElement, Fragment, memo, useState, useEffect, useMemo, useCallback, useId };",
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
        "import * as ReactStub from 'react';",
        "import * as WeaverStub from '@hikoo-core/ai-weaver-ui/react';",
        "import { WorkspaceSandboxCard } from './components/WorkspaceSandboxCard.tsx';",
        "import { t } from './i18n.ts';",
        "export { ReactStub, WeaverStub, WorkspaceSandboxCard, t };",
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

const BASE_DETAIL = {
  id: "ws-demo",
  name: "Demo Workspace",
  root: "/tmp/ws-demo",
  rootMissing: false,
};

const BASE_DRAFT = {
  fileScope: "workspace",
  extraWritePaths: [],
  localPortMode: "restricted",
  allowedLocalPorts: [],
  egressMode: null,
  allowedDomains: [],
};

describe("#152 WorkspaceSandboxCard honest seat write-boundary coverage", () => {
  it("surfaces mixed protected vs unprotected seats honestly in zh-CN and en without blanket isolation claims", async () => {
    const { ReactStub, WeaverStub, WorkspaceSandboxCard } = await loadSandboxCardHarness();

    const mixedInspect = {
      supported: true,
      platform: "darwin",
      proxyEnforced: true,
      enabled: true,
      fileScope: "workspace",
      defaultWritePaths: ["/tmp/ws-demo"],
      extraWritePaths: [],
      cacheWritePaths: [],
      seatCoverage: [
        {
          memberId: "backend",
          memberName: "纯后端大龙女",
          engineLabel: "Codex CLI",
          targetId: "codex",
          kind: "cli",
          writeBoundaryProtected: true,
          reasonCode: "enforced",
        },
        {
          memberId: "track-lead",
          memberName: "方向负责猫猫",
          engineLabel: "Antigravity CLI",
          targetId: "antigravity-cli",
          kind: "cli",
          writeBoundaryProtected: false,
          reasonCode: "adapter_unadapted",
        },
        {
          memberId: "designer",
          memberName: "样式桌面端",
          engineLabel: "Cursor Desktop",
          targetId: "cursor-desktop",
          kind: "desktop",
          readOnly: true,
          writeBoundaryProtected: false,
          reasonCode: "desktop_app",
        },
      ],
    };

    for (const locale of ["zh-CN", "en"]) {
      ReactStub.__reset();
      WeaverStub.__setLocale(locale);
      ReactStub.__beginRender();
      const tree = WorkspaceSandboxCard({
        detail: BASE_DETAIL,
        sandboxInspect: mixedInspect,
        inspectLoading: false,
        inspectError: null,
        draft: BASE_DRAFT,
        dirty: false,
        embedded: true,
        onPatchDraft: () => {},
      });

      const coverageSections = findElements(tree, (el) => el.props?.["data-sandbox-coverage"] !== undefined);
      assert.equal(coverageSections.length, 1, `[${locale}] must render honest seat coverage section`);

      const seatRows = findElements(tree, (el) => typeof el.props?.["data-sandbox-seat"] === "string");
      assert.equal(seatRows.length, 3, `[${locale}] must list all 3 seats`);

      const byId = Object.fromEntries(seatRows.map((el) => [el.props["data-sandbox-seat"], el]));
      assert.equal(byId.backend.props["data-protected"], "true");
      assert.equal(byId.backend.props["data-reason"], "enforced");
      assert.equal(byId["track-lead"].props["data-protected"], "false");
      assert.equal(byId["track-lead"].props["data-reason"], "adapter_unadapted");
      assert.equal(byId.designer.props["data-protected"], "false");
      assert.equal(byId.designer.props["data-reason"], "desktop_app");

      const warnNotices = findElements(tree, (el) => el.type === "Notice" && el.props?.tone === "warn");
      assert.ok(warnNotices.length >= 1, `[${locale}] must display warning notice when unprotected seats exist`);

      const fullText = collectText(tree);
      assert.ok(fullText.includes("1 / 3"), `[${locale}] must show exact 1 / 3 protected ratio, got: ${fullText}`);
      assert.ok(fullText.includes("Antigravity CLI"), `[${locale}] must name unprotected engine`);
      assert.ok(fullText.includes("Cursor Desktop"), `[${locale}] must name desktop engine`);
      assert.ok(!fullText.includes("受控隔离已启用"), `[${locale}] must never claim blanket isolation active`);
      assert.ok(!fullText.includes("Isolation Active"), `[${locale}] must never claim blanket isolation active`);
      assert.ok(!fullText.includes("library.sandbox."), `[${locale}] must not leak raw i18n keys`);
    }
  });

  it("distinguishes all-protected, all-unprotected, full_machine and platform_unsupported states", async () => {
    const { ReactStub, WeaverStub, WorkspaceSandboxCard } = await loadSandboxCardHarness();
    WeaverStub.__setLocale("zh-CN");

    // 1) All protected -> 0 warn notices, ok summary badge
    ReactStub.__reset();
    ReactStub.__beginRender();
    const allProtectedTree = WorkspaceSandboxCard({
      detail: BASE_DETAIL,
      sandboxInspect: {
        supported: true,
        enabled: true,
        defaultWritePaths: [],
        extraWritePaths: [],
        cacheWritePaths: [],
        seatCoverage: [
          {
            memberId: "lead",
            memberName: "组长",
            engineLabel: "Claude Code",
            targetId: "claude-code",
            kind: "cli",
            writeBoundaryProtected: true,
            reasonCode: "enforced",
          },
        ],
      },
      inspectLoading: false,
      inspectError: null,
      draft: BASE_DRAFT,
      dirty: false,
      embedded: true,
      onPatchDraft: () => {},
    });
    const allOkSummary = findElements(allProtectedTree, (el) => el.props?.["data-sandbox-coverage-state"] === "all-protected");
    assert.equal(allOkSummary.length, 1);
    const allOkWarns = findElements(allProtectedTree, (el) => el.type === "Notice" && el.props?.tone === "warn");
    assert.equal(allOkWarns.length, 0);

    // 2) All unprotected (e.g. full_machine + unresolved) -> none-protected state + warn notice
    ReactStub.__reset();
    ReactStub.__beginRender();
    const noneProtectedTree = WorkspaceSandboxCard({
      detail: BASE_DETAIL,
      sandboxInspect: {
        supported: true,
        enabled: false,
        defaultWritePaths: [],
        extraWritePaths: [],
        cacheWritePaths: [],
        seatCoverage: [
          {
            memberId: "m1",
            memberName: "成员A",
            engineLabel: "Codex CLI",
            kind: "cli",
            writeBoundaryProtected: false,
            reasonCode: "full_machine",
          },
          {
            memberId: "m2",
            memberName: "成员B",
            engineLabel: "Unknown",
            kind: "unknown",
            writeBoundaryProtected: false,
            reasonCode: "unresolved",
          },
        ],
      },
      inspectLoading: false,
      inspectError: null,
      draft: { ...BASE_DRAFT, fileScope: "full-machine" },
      dirty: false,
      embedded: true,
      onPatchDraft: () => {},
    });
    const noneSummary = findElements(noneProtectedTree, (el) => el.props?.["data-sandbox-coverage-state"] === "none-protected");
    assert.equal(noneSummary.length, 1);
    const noneText = collectText(noneProtectedTree);
    assert.ok(noneText.includes("0 / 2"));
    assert.ok(findElements(noneProtectedTree, (el) => el.type === "Notice" && el.props?.tone === "warn").length >= 1);
  });
});
