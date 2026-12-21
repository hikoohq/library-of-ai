import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { i18n } from "@hikoo-core/ai-weaver-ui";
import { build } from "esbuild";

test("native history warnings are localized and hidden from other sources", async t => {
  const { outputFiles } = await build({
    entryPoints: [fileURLToPath(new URL("../ui/src/library-types.ts", import.meta.url))],
    bundle: true, format: "esm", platform: "node", write: false,
    plugins: [{ name: "resolve-hikoo-packages", setup(builder) {
      builder.onResolve({ filter: /^@hikoo-core\// }, ({ path }) => ({ path: import.meta.resolve(path), external: true }));
    } }],
  });
  const { filterVisibleHistoryWarnings, formatHistoryWarningMessage } = await import(
    `data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString("base64")}`);
  const legacy = { message: "Could not list native sessions for antigravity-cli." };
  const other = { message: "Workspace history could not be read." };
  assert.deepEqual([filterVisibleHistoryWarnings([legacy, other], "workspace"),
    filterVisibleHistoryWarnings([legacy, other], "native")], [[other], [legacy, other]]);

  const previous = i18n.get();
  t.after(() => i18n.set(previous));
  const names = { targetNames: { "antigravity-cli": "Antigravity CLI" } };
  const labels = ["zh-CN", "en"].map(locale => {
    i18n.set(locale);
    return formatHistoryWarningMessage(legacy, names);
  });
  assert.deepEqual(labels, ["无法读取 Antigravity CLI 的本机原生会话。", "Could not load native sessions for Antigravity CLI."]);
  i18n.set("zh-CN");
  assert.equal(
    formatHistoryWarningMessage(legacy, { targetNames: { "antigravity-cli": "antigravity-cli" } }),
    "无法读取 Antigravity 的本机原生会话。",
  );
});
