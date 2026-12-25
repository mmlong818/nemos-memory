import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Nemos, type BeliefState, type WriteMemoryInput } from "../../src/index.js";
import { makeMockLLMConfig } from "../helpers.js";

function cleanup(path: string): void {
  for (const target of [path, `${path}-wal`, `${path}-shm`]) {
    if (existsSync(target)) rmSync(target, { force: true });
  }
}

function config(path: string) {
  return {
    storage: { type: "sqlite" as const, path },
    llm: makeMockLLMConfig(),
    features: { autoLinking: false },
    worker: { manualWorker: true },
  };
}

function residence(subject: string, city: string): WriteMemoryInput {
  return {
    layer: "personal_semantic",
    content: `${subject} lives in ${city}`,
    source: { authoritative: false, origin: "test", chain_depth: 1, extractor: "user_typed" },
    subject,
    predicate: "residence.current",
    object: city,
    trustTier: 1,
    utteranceMode: "literal",
  };
}

test("split restores only states changed by its merge and persists that ownership across restart", async () => {
  const path = join(tmpdir(), `nemos-review-identity-${process.pid}-${Date.now()}.db`);
  cleanup(path);
  let nemos = new Nemos(config(path));
  let user = nemos.forUser("alice");

  const invalidated = await user.write(residence("contact:invalidated", "Fuzhou"));
  await user.invalidate(invalidated.id, "obsolete before identity merge");
  const superseded = await user.write(residence("contact:superseded", "Shanghai"));
  const stale = await user.write(residence("contact:stale", "Beijing"));
  nemos.raw().storage.updateMemoryBeliefState("default", "alice", stale.layer, stale.id, "stale");
  const activeLeft = await user.write(residence("contact:left", "Xiamen"));
  const activeRight = await user.write(residence("contact:right", "Shenzhen"));
  const postMergeInvalidated = await user.write(residence("contact:after", "Hangzhou"));
  const postMergeStale = await user.write(residence("contact:after-stale", "Nanjing"));

  nemos.raw().storage.updateMemoryBeliefState("default", "alice", superseded.layer, superseded.id, "superseded");
  const subjects = [
    "contact:invalidated",
    "contact:superseded",
    "contact:stale",
    "contact:left",
    "contact:right",
    "contact:after",
    "contact:after-stale",
  ];
  const merged = await user.mergeIdentity(subjects, "contact:canonical");

  assert.equal(nemos.raw().storage.findById("default", "alice", invalidated.id)?.belief_state, "invalidated");
  assert.equal(nemos.raw().storage.findById("default", "alice", superseded.id)?.belief_state, "superseded");
  assert.equal(nemos.raw().storage.findById("default", "alice", stale.id)?.belief_state, "stale");
  assert.equal(nemos.raw().storage.findById("default", "alice", activeLeft.id)?.belief_state, "disputed");
  assert.equal(nemos.raw().storage.findById("default", "alice", activeRight.id)?.belief_state, "disputed");

  await user.invalidate(postMergeInvalidated.id, "changed after identity merge");
  nemos.raw().storage.updateMemoryBeliefState(
    "default",
    "alice",
    postMergeStale.layer,
    postMergeStale.id,
    "stale",
  );
  await nemos.close();

  nemos = new Nemos(config(path));
  user = nemos.forUser("alice");
  await user.splitIdentity(merged.id);

  const expected = new Map<string, BeliefState>([
    [invalidated.id, "invalidated"],
    [superseded.id, "superseded"],
    [stale.id, "stale"],
    [activeLeft.id, "active"],
    [activeRight.id, "active"],
    [postMergeInvalidated.id, "invalidated"],
    [postMergeStale.id, "stale"],
  ]);
  for (const [id, state] of expected) {
    assert.equal(nemos.raw().storage.findById("default", "alice", id)?.belief_state ?? "active", state, id);
  }
  assert.equal((await user.search("Fuzhou")).some((memory) => memory.id === invalidated.id), false);
  assert.equal((await user.search("Xiamen")).some((memory) => memory.id === activeLeft.id), true);

  await nemos.close();
  cleanup(path);
});
