import { getReactProps, withFakeDom as withSharedFakeDom } from "@hikoo-core/ai-weaver-ui/testing/dom";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { build as esbuild } from "esbuild";
import { DEFAULT_UI_PREFERENCES } from "@hikoo-core/ai-law-contracts";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const UI_SRC = join(TEST_DIR, "../src");

let cachedBundle;
function loadBundle() {
  if (cachedBundle) return cachedBundle;
  cachedBundle = (async () => {
    const plugin = {
      name: "library-delete-entry-align-externals",
      setup(b) {
        b.onResolve({ filter: /^(react|react\/jsx-runtime|react-dom|react-dom\/client|react-dom\/server)$/ }, (args) => ({
          path: import.meta.resolve(args.path),
          external: true,
        }));
      },
    };
    const built = await esbuild({
      stdin: {
        contents: [
          'export { i18n } from "@hikoo-core/ai-weaver-ui";',
          'export { PaperToastProvider, UiBridgeProvider } from "@hikoo-core/ai-weaver-ui/react";',
          'export { WorkspaceDetail } from "./components/WorkspaceDetail.tsx";',
        ].join("\n"),
        resolveDir: UI_SRC,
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
  })();
  return cachedBundle;
}

function withFakeDom(fn) {
  return withSharedFakeDom(async ({ doc, window: win, container }) => {
    win.getComputedStyle = () => ({ overflowY: "visible", overflowX: "visible", maxWidth: "320px", getPropertyValue: () => "" });
    const origCreate = doc.createElement.bind(doc);
    doc.createElement = (tag) => {
      const el = origCreate(tag);
      el.getBoundingClientRect = () => ({ left: 900, top: 20, right: 932, bottom: 52, width: 32, height: 32 });
      return el;
    };
    return fn({ doc, container });
  });
}

const reactProps = (el) => getReactProps(el) ?? {};
const flush = async (n = 8) => {
  for (let i = 0; i < n; i++) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 10));
};

function makeDetail(overrides = {}) {
  return {
    id: "ws-demo",
    name: "Demo Workspace",
    rootPath: "/tmp/demo-ws",
    rootMissing: false,
    archived: false,
    relayThreadCount: 0,
    userTags: [],
    entries: [],
    activeSessions: [],
    worktrees: [],
    identityIds: [],
    associatedIdentities: [],
    repos: [],
    workspace: {
      id: "ws-demo",
      name: "Demo Workspace",
      rootPath: "/tmp/demo-ws",
      repos: [],
      sandbox: {
        fileScope: "workspace",
        extraWritePaths: [],
        localPortMode: "restricted",
        allowedLocalPorts: [],
        egressMode: "normal",
        allowedDomains: [],
      },
    },
    ...overrides,
  };
}

function makeBridge(detail, locale = "zh-CN") {
  return {
    platform: "darwin",
    nodeId: "local",
    invoke: async (method) => {
      if (method === "workspaces.files.list") {
        return { rootPath: detail.rootPath, entries: [], repos: [], totalBytes: 0 };
      }
      if (method === "workspaces.cleanup.inspect") {
        return {
          workspaceId: detail.id,
          rootPath: detail.rootPath,
          planRevision: "rev-1",
          hasBoundGroup: Boolean(detail.group),
          activeSessionCount: 0,
          activeSessions: [],
          relayActive: false,
          historianRunning: false,
          reclaimableBytes: 0,
          reclaimableCount: 0,
          totalBytes: 0,
          categories: [],
          items: [],
          tmpLink: { exists: false },
          externWorktrees: [],
          sandbox: {
            supported: true,
            enabled: true,
            seatCoverage: [],
            defaultWritePaths: [],
            extraWritePaths: [],
            cacheWritePaths: [],
          },
        };
      }
      if (method === "workspace.services.list") {
        return { workspaceId: detail.id, services: [], ports: [] };
      }
      return {};
    },
    onEvent: () => () => {},
    getPreferences: async () => ({ ...DEFAULT_UI_PREFERENCES, locale }),
    setPreferences: async (p) => ({ ...DEFAULT_UI_PREFERENCES, locale, ...p }),
    onPreferencesChange: () => () => {},
  };
}

describe("WorkspaceDetail top-bar unregister ActionMenu (charter §4.1)", () => {
  it("unbound normal workspace exposes danger unregister item with #i-trash and triggers onUnregister", async () => {
    const { PaperToastProvider, UiBridgeProvider, WorkspaceDetail, i18n } = await loadBundle();
    for (const locale of ["zh-CN", "en"]) {
      i18n.set(locale);
      await withFakeDom(async ({ doc, container }) => {
        const unregisterCalls = [];
        const detail = makeDetail({ id: "ws-plain", name: "Plain Workspace", rootMissing: false, group: undefined });
        const root = createRoot(container);
        try {
          await act(async () => {
            root.render(
              createElement(
                UiBridgeProvider,
                { bridge: makeBridge(detail, locale), scrollbars: "native" },
                createElement(
                  PaperToastProvider,
                  null,
                  createElement(WorkspaceDetail, {
                    detail,
                    embedded: false,
                    onSaved: () => {},
                    onRefresh: () => {},
                    onUnregister: (ws) => unregisterCalls.push(ws),
                    onNavigateGroup: () => {},
                    onNavigateChat: () => {},
                    onNavigateResumeSeat: () => {},
                    onResumedWorkbench: () => {},
                    onOpenHistoryReader: () => {},
                    onLaunchWorkspace: () => {},
                    onLaunchWorktree: () => {},
                    onRemoveWorktree: () => {},
                    onBranch: () => {},
                    onWorktree: () => {},
                    onClone: () => {},
                    onExported: () => {},
                    onCleaned: () => {},
                    onStatus: () => {},
                  }),
                ),
              ),
            );
            await flush();
          });

          const trigger = container.findAll((el) => el.getAttribute("data-action-menu-trigger") === "true")[0];
          assert.ok(trigger, `expected top-bar ActionMenu trigger in ${locale}`);
          assert.equal(
            trigger.getAttribute("aria-label"),
            locale === "en" ? "More workspace actions" : "更多工作区操作",
          );

          await act(async () => {
            reactProps(trigger).onClick?.();
            await flush();
          });

          const item = doc.body.findAll((el) => el.getAttribute("data-action-menu-item") === "unregister")[0];
          assert.ok(item, `expected unregister menuitem in ${locale}`);
          assert.equal(item.disabled, false);
          assert.equal(item.classList.contains("sp-menu-item--danger"), true);
          assert.equal(
            item.findAll((el) => el.classList.contains("sp-menu-item-label"))[0]?.textContent,
            locale === "en" ? "Unregister Only…" : "仅取消登记…",
          );
          assert.equal(
            item.findAll((el) => el.tagName === "USE" && el.getAttribute("href") === "#i-trash").length,
            1,
            "unregister menuitem must render #i-trash svg icon",
          );
          assert.equal(
            item.findAll((el) => el.classList.contains("sp-menu-item-desc")).length,
            0,
            "unbound workspace unregister item must not render bound-group hint",
          );

          await act(async () => {
            reactProps(item).onClick?.();
            await flush();
          });
          assert.deepEqual(unregisterCalls, [{ id: "ws-plain", name: "Plain Workspace", rootMissing: false }]);

          // Also confirm the overview cleanup bottom unregister button remains intact
          const overviewTab = container.findAll(
            (el) => el.tagName === "BUTTON" && (el.textContent.includes("概览与清理") || el.textContent.includes("Overview & Cleanup")),
          )[0];
          assert.ok(overviewTab, "expected overview sub-tab");
          await act(async () => {
            reactProps(overviewTab).onClick?.();
            await flush();
          });
          const bottomBtn = container.findAll(
            (el) => el.tagName === "BUTTON" && (el.textContent.includes("仅取消登记") || el.textContent.includes("Unregister Only")),
          )[0];
          assert.ok(bottomBtn, "expected overview cleanup bottom unregister button to remain present");
          assert.equal(bottomBtn.disabled, false);
        } finally {
          await act(async () => { root.unmount(); });
        }
      });
    }
  });

  it("group-bound normal workspace disables top-bar unregister item with bilingual bound hint", async () => {
    const { PaperToastProvider, UiBridgeProvider, WorkspaceDetail, i18n } = await loadBundle();
    for (const locale of ["zh-CN", "en"]) {
      i18n.set(locale);
      await withFakeDom(async ({ doc, container }) => {
        const unregisterCalls = [];
        const detail = makeDetail({
          id: "ws-bound",
          name: "Bound Workspace",
          rootMissing: false,
          group: { name: "Alpha Team", memberCount: 3, lifecycle: "active" },
        });
        const root = createRoot(container);
        try {
          await act(async () => {
            root.render(
              createElement(
                UiBridgeProvider,
                { bridge: makeBridge(detail, locale), scrollbars: "native" },
                createElement(
                  PaperToastProvider,
                  null,
                  createElement(WorkspaceDetail, {
                    detail,
                    embedded: false,
                    onSaved: () => {},
                    onRefresh: () => {},
                    onUnregister: (ws) => unregisterCalls.push(ws),
                    onNavigateGroup: () => {},
                    onNavigateChat: () => {},
                    onNavigateResumeSeat: () => {},
                    onResumedWorkbench: () => {},
                    onOpenHistoryReader: () => {},
                    onLaunchWorkspace: () => {},
                    onLaunchWorktree: () => {},
                    onRemoveWorktree: () => {},
                    onBranch: () => {},
                    onWorktree: () => {},
                    onClone: () => {},
                    onExported: () => {},
                    onCleaned: () => {},
                    onStatus: () => {},
                  }),
                ),
              ),
            );
            await flush();
          });

          const trigger = container.findAll((el) => el.getAttribute("data-action-menu-trigger") === "true")[0];
          assert.ok(trigger);
          await act(async () => {
            reactProps(trigger).onClick?.();
            await flush();
          });

          const item = doc.body.findAll((el) => el.getAttribute("data-action-menu-item") === "unregister")[0];
          assert.ok(item);
          assert.equal(item.disabled, true, `bound workspace unregister must be disabled in ${locale}`);
          assert.equal(item.classList.contains("sp-menu-item--danger"), true);
          const desc = item.findAll((el) => el.classList.contains("sp-menu-item-desc"))[0];
          assert.ok(desc, `bound workspace unregister must show hint description in ${locale}`);
          assert.equal(
            desc.textContent,
            locale === "en"
              ? "Linked to a project group — unlink it in Groups first."
              : "当前工作区绑定了项目组，请先在项目组中解绑后再取消登记。",
          );

          await act(async () => {
            reactProps(item).onClick?.();
            await flush();
          });
          assert.equal(unregisterCalls.length, 0, "clicking disabled bound unregister must not fire onUnregister");
        } finally {
          await act(async () => { root.unmount(); });
        }
      });
    }
  });

  it("rootMissing workspace keeps red remove-invalid button and does NOT render duplicate top-bar ActionMenu", async () => {
    const { PaperToastProvider, UiBridgeProvider, WorkspaceDetail, i18n } = await loadBundle();
    i18n.set("zh-CN");
    await withFakeDom(async ({ container }) => {
      const unregisterCalls = [];
      const detail = makeDetail({
        id: "ws-missing",
        name: "Missing Workspace",
        rootMissing: true,
        group: undefined,
      });
      const root = createRoot(container);
      try {
        await act(async () => {
          root.render(
            createElement(
              UiBridgeProvider,
              { bridge: makeBridge(detail, "zh-CN"), scrollbars: "native" },
              createElement(
                PaperToastProvider,
                null,
                createElement(WorkspaceDetail, {
                  detail,
                  embedded: false,
                  onSaved: () => {},
                  onRefresh: () => {},
                  onUnregister: (ws) => unregisterCalls.push(ws),
                  onNavigateGroup: () => {},
                  onNavigateChat: () => {},
                  onNavigateResumeSeat: () => {},
                  onResumedWorkbench: () => {},
                  onOpenHistoryReader: () => {},
                  onLaunchWorkspace: () => {},
                  onLaunchWorktree: () => {},
                  onRemoveWorktree: () => {},
                  onBranch: () => {},
                  onWorktree: () => {},
                  onClone: () => {},
                  onExported: () => {},
                  onCleaned: () => {},
                  onStatus: () => {},
                }),
              ),
            ),
          );
          await flush();
        });

        assert.equal(
          container.findAll((el) => el.getAttribute("data-action-menu-trigger") === "true").length,
          0,
          "rootMissing workspace must NOT add a duplicate ... ActionMenu",
        );

        const removeInvalidBtn = container.findAll(
          (el) => el.tagName === "BUTTON" && el.className.includes("sp-button--danger") && el.textContent.includes("移除失效登记"),
        )[0];
        assert.ok(removeInvalidBtn, "rootMissing workspace must keep red 移除失效登记 button");
        await act(async () => {
          reactProps(removeInvalidBtn).onClick?.();
          await flush();
        });
        assert.deepEqual(unregisterCalls, [{ id: "ws-missing", name: "Missing Workspace", rootMissing: true }]);
      } finally {
        await act(async () => { root.unmount(); });
      }
    });
  });
});
