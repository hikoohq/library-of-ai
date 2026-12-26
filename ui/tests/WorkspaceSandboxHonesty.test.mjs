import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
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
        "import { i18n } from '@hikoo-core/ai-weaver-ui';",
        "import { WorkspaceSandboxCard } from './components/WorkspaceSandboxCard.tsx';",
        "import { t } from './i18n.ts';",
        "export { ReactStub, WeaverStub, i18n, WorkspaceSandboxCard, t };",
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

describe("#152 WorkspaceSandboxCard honest seat write-boundary coverage (M01/B4/UX-1/UX-2/UX-4)", () => {
  it("surfaces mixed protected vs unprotected seats honestly in zh-CN and en with natural copy, restart caveat, and expanded mixed rows", async () => {
    const { ReactStub, WeaverStub, i18n, WorkspaceSandboxCard } = await loadSandboxCardHarness();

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
          targetId: "codex-cli",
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
      i18n.set(locale);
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

      // Mixed state must NOT hide seats inside collapsed <details>
      assert.equal(
        findElements(tree, (el) => el.props?.["data-sandbox-coverage-collapsed"] !== undefined).length,
        0,
        `[${locale}] mixed partial state should expand member rows directly`,
      );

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
      // M01: must state saved-policy / restart caveat rather than claiming live active isolation
      if (locale === "zh-CN") {
        assert.ok(fullText.includes("重启"), `zh-CN must mention running sessions need restart (M01), got: ${fullText}`);
        assert.ok(!fullText.includes("覆盖实况"), `zh-CN must not claim live runtime status (M01)`);
      } else {
        assert.ok(/restart/i.test(fullText), `en must mention restart for running sessions (M01), got: ${fullText}`);
      }
      // B4 / UX-4: no blanket claims or engineering jargon
      for (const forbidden of [
        "受控隔离已启用",
        "Isolation Active",
        "内核写隔离",
        "适配器未接入",
        "嵌套沙箱豁免",
        "nested sandbox exemption",
        "member(s)",
        "library.sandbox.",
      ]) {
        assert.ok(!fullText.includes(forbidden), `[${locale}] must not contain "${forbidden}", got: ${fullText}`);
      }
    }
  });

  it("collapses member details by default for all-protected and none-protected states while retaining restart guidance", async () => {
    const { ReactStub, WeaverStub, i18n, WorkspaceSandboxCard } = await loadSandboxCardHarness();
    WeaverStub.__setLocale("zh-CN");
    i18n.set("zh-CN");

    // 1) All protected -> 0 warn notices, collapsed <details>, restart lifecycle hint present (M01 + B4)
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
            targetId: "claude-code-cli",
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
    assert.equal(findElements(allProtectedTree, (el) => el.props?.["data-sandbox-coverage-state"] === "all-protected").length, 1);
    assert.equal(findElements(allProtectedTree, (el) => el.props?.["data-sandbox-coverage-collapsed"] !== undefined).length, 1);
    assert.equal(findElements(allProtectedTree, (el) => el.type === "Notice" && el.props?.tone === "warn").length, 0);
    assert.ok(collectText(allProtectedTree).includes("重启"), "all-protected state must remind running sessions need restart (M01)");

    // 2) All unprotected (full_machine + unresolved) -> none-protected, warn notice, collapsed <details>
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
            engineLabel: "未知引擎",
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
    assert.equal(findElements(noneProtectedTree, (el) => el.props?.["data-sandbox-coverage-state"] === "none-protected").length, 1);
    assert.equal(findElements(noneProtectedTree, (el) => el.props?.["data-sandbox-coverage-collapsed"] !== undefined).length, 1);
    assert.ok(collectText(noneProtectedTree).includes("0 / 2"));
    assert.ok(findElements(noneProtectedTree, (el) => el.type === "Notice" && el.props?.tone === "warn").length >= 1);
  });

  it("wires collapsed AdvancedSection unprotected summary chip (UX-1) and 390px flex-basis auto CSS without hex or transition:all (UX-2)", async () => {
    const detailSrc = await readFile(fileURLToPath(new URL("../src/components/WorkspaceDetail.tsx", import.meta.url)), "utf8");
    assert.ok(detailSrc.includes("sandboxUnprotected"), "WorkspaceDetail must expose sandboxUnprotected summary chip when collapsed");
    assert.ok(detailSrc.includes("library.adv.sum.sandboxUnprotected"));

    const css = await readFile(fileURLToPath(new URL("../src/styles/library-ux17.css", import.meta.url)), "utf8");
    const cssNoComments = css.replace(/\/\*[\s\S]*?\*\//g, "");
    assert.match(cssNoComments, /@media\s*\(max-width:\s*480px\)[\s\S]*\.library-sandbox-coverage-seat\s*\{[\s\S]*flex:\s*0\s+0\s+auto/);
    assert.doesNotMatch(cssNoComments, /#[0-9a-fA-F]{3,8}\b/, "library-ux17.css must contain 0 hardcoded hex colors");
    assert.doesNotMatch(cssNoComments, /transition\s*:\s*all/i, "library-ux17.css must contain 0 transition:all");
  });

  it("W3-25: delegates extra write-path Enter solely to DirectoryPickerField.onEnter without wrapper keydown hijack (real host path)", async () => {
    const realDir = mkdtempSync(join(tmpdir(), "hikoo-w3-25-ws-"));
    try {
      const { ReactStub, WeaverStub, i18n, WorkspaceSandboxCard } = await loadSandboxCardHarness();
      WeaverStub.__setLocale("zh-CN");
      i18n.set("zh-CN");
      ReactStub.__reset();
      let draft = { ...BASE_DRAFT, fileScope: "workspace-plus" };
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
