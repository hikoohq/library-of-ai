import * as assert from "node:assert/strict";
import { test } from "node:test";
import { groupSessionGenerations, type SessionGenerationRecordLike } from "./session-generations.js";

interface StubHistory extends SessionGenerationRecordLike {
  key: string;
}

const keyOf = (item: StubHistory) => item.key;

test("merges workspace seat generations and keeps separate seats / unrelated relays distinct", () => {
  const items: StubHistory[] = [
    {
      key: "r-2",
      sourceKind: "workspace",
      recordId: "r-2",
      predecessorRecordId: "r-1",
      workspaceId: "ws-a",
      memberId: "dev",
      createdAt: "2026-12-11T02:00:00Z",
      updatedAt: "2026-12-11T02:30:00Z",
      active: true,
    },
    {
      key: "r-1",
      sourceKind: "workspace",
      recordId: "r-1",
      workspaceId: "ws-a",
      memberId: "dev",
      createdAt: "2026-12-11T01:00:00Z",
      updatedAt: "2026-12-11T01:15:00Z",
    },
    {
      key: "rel-1",
      sourceKind: "relay",
      recordId: "rel-1",
      relayThreadId: "t-1",
      createdAt: "2026-12-11T01:00:00Z",
    },
    {
      key: "rel-2",
      sourceKind: "relay",
      recordId: "rel-2",
      relayThreadId: "t-1",
      createdAt: "2026-12-11T02:00:00Z",
    },
  ];

  const groups = groupSessionGenerations(items, keyOf);
  assert.equal(groups.length, 3);
  const dev = groups.find((g) => g.groupKey === "seat:ws-a:dev");
  assert.ok(dev);
  assert.deepEqual(dev.generations.map((g) => g.recordId), ["r-1", "r-2"]);
  assert.equal(dev.latest.recordId, "r-2");
  assert.equal(dev.active, true);
  assert.ok(groups.some((g) => g.groupKey === "single:rel-1"));
  assert.ok(groups.some((g) => g.groupKey === "single:rel-2"));
});

test("handles explicit relay handoff chain and guards against cycles", () => {
  const items: StubHistory[] = [
    {
      key: "h2",
      sourceKind: "relay",
      recordId: "h2",
      predecessorRecordId: "h1",
      relayThreadId: "t-9",
      createdAt: "2026-12-11T02:00:00Z",
    },
    {
      key: "h1",
      sourceKind: "relay",
      recordId: "h1",
      predecessorRecordId: "h2",
      relayThreadId: "t-9",
      createdAt: "2026-12-11T01:00:00Z",
    },
  ];

  const groups = groupSessionGenerations(items, keyOf);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].groupKey, "chain:h1");
  assert.deepEqual(groups[0].generations.map((g) => g.recordId), ["h1", "h2"]);
});
