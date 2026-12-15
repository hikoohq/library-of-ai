import * as assert from "node:assert/strict";
import { test } from "node:test";
import {
  resolveHistoryAssistantRoleLabel,
  resolveHistorySpeakerLabel,
  type HistorySpeakerCatalog,
} from "./session-display.js";

const CATALOG: HistorySpeakerCatalog = {
  identityNames: { neko: "猫猫", "whale-max": "大肥鱼" },
  harnessNames: { "claude-main": "Claude Code", "codex-main": "Codex" },
  targetNames: { "claude-code": "Claude Code", "codex-cli": "Codex" },
  associatedIdentities: [
    { id: "dragon-sol", name: "大龙女", ref: { identity: "dragon-sol" } },
  ],
};

test("resolveHistoryAssistantRoleLabel follows saved identity > engine > undefined", () => {
  assert.equal(
    resolveHistoryAssistantRoleLabel(
      { sourceKind: "workspace", memberId: "front-lead-neko", identityRef: { identity: "neko" }, targetId: "antigravity-desktop" },
      CATALOG,
    ),
    "猫猫 · front-lead-neko",
  );
  assert.equal(
    resolveHistoryAssistantRoleLabel(
      { sourceKind: "relay", identityRef: { identity: "dragon-sol" }, targetId: "codex-cli" },
      CATALOG,
    ),
    "大龙女",
  );
  assert.equal(
    resolveHistoryAssistantRoleLabel(
      { sourceKind: "standalone", identityRef: { identity: "deleted-id" }, targetId: "claude-code" },
      CATALOG,
    ),
    "Claude Code",
  );
  assert.equal(
    resolveHistoryAssistantRoleLabel({ sourceKind: "standalone", identityRef: { identity: "deleted-id" } }, CATALOG),
    undefined,
  );
  assert.equal(
    resolveHistoryAssistantRoleLabel({ sourceKind: "standalone", targetId: "antigravity-desktop" }, {}),
    "Antigravity",
  );
  assert.equal(
    resolveHistorySpeakerLabel({ sourceKind: "standalone" }, {}, { fallback: "Assistant" }),
    "Assistant",
  );
});

test("resolveHistoryAssistantRoleLabel prioritizes associatedIdentities and separates harnessKeys from targetId", () => {
  const catalog: HistorySpeakerCatalog = {
    associatedIdentities: [
      { id: "neko", name: "工作区猫猫", ref: { identity: "neko" } },
    ],
    identityNames: { neko: "全局猫猫" },
    harnessNames: { "codex-cli": "My Claude Harness" },
    targetNames: { "claude-code": "Claude Code" },
  };
  // associatedIdentities takes priority over identityNames
  assert.equal(
    resolveHistoryAssistantRoleLabel({ sourceKind: "standalone", identityRef: { identity: "neko" }, targetId: "claude-code" }, catalog),
    "工作区猫猫",
  );
  // targetId must NOT be looked up in harnessNames
  assert.equal(
    resolveHistoryAssistantRoleLabel({ sourceKind: "native", targetId: "codex-cli" }, catalog),
    "Codex",
  );
  // Explicit harnessId matching harnessNames resolves to harness display name
  assert.equal(
    resolveHistoryAssistantRoleLabel({ sourceKind: "standalone", harnessId: "codex-cli", targetId: "claude-code" }, catalog),
    "My Claude Harness",
  );
  // Unknown harness + unknown targetId falls back to targetId (never harness slug)
  assert.equal(
    resolveHistoryAssistantRoleLabel(
      { sourceKind: "standalone", harnessId: "deleted-harness", targetId: "custom-engine-y" },
      {},
    ),
    "custom-engine-y",
  );
  // Unknown harness + empty targetId returns undefined (never harness slug)
  assert.equal(
    resolveHistoryAssistantRoleLabel(
      { sourceKind: "standalone", identityRef: { harness: "deleted-harness" }, harnessId: "deleted-harness" },
      {},
    ),
    undefined,
  );
});

test("resolveHistoryAssistantRoleLabel ignores Object.prototype keys in engine and catalog maps", () => {
  const emptyCatalog: HistorySpeakerCatalog = {
    identityNames: {},
    harnessNames: {},
    targetNames: {},
  };
  assert.equal(
    resolveHistoryAssistantRoleLabel(
      { sourceKind: "workspace", memberId: "seat-1", targetId: "constructor" },
      emptyCatalog,
    ),
    "constructor · seat-1",
  );
  assert.equal(
    resolveHistoryAssistantRoleLabel(
      {
        sourceKind: "workspace",
        memberId: "seat-1",
        identityRef: { identity: "constructor" },
        harnessId: "toString",
        targetId: "valueOf",
      },
      emptyCatalog,
    ),
    "valueOf · seat-1",
  );
  assert.equal(
    resolveHistoryAssistantRoleLabel(
      {
        sourceKind: "workspace",
        memberId: "seat-1",
        identityRef: { harness: "toString" },
        targetId: "constructor",
      },
      emptyCatalog,
    ),
    "constructor · seat-1",
  );
});
