import * as assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

describe("Items 6 & 8: library-of-ai UI two-phase shallow files and hidden hibernation suite", () => {
  it("runs ui/tests/LibraryPerf.test.mjs", () => {
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const output = execFileSync(process.execPath, ["--test", resolve(REPO_ROOT, "ui/tests/LibraryPerf.test.mjs")], {
      cwd: REPO_ROOT,
      env,
      encoding: "utf8",
    });
    assert.match(output, /pass\s+2/);
    assert.match(output, /fail\s+0/);
  });
});
