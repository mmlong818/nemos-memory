import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Nemos, type WriteMemoryInput } from "../../src/index.js";
import { makeMockLLMConfig } from "../helpers.js";

function cleanup(path: string): void {
  for (const target of [path, `${path}-wal`, `${path}-shm`]) {
    if (existsSync(target)) rmSync(target, { force: true });
  }
}

function config(path: string, tenantId: string) {
  return {
    tenantId,
    storage: { type: "sqlite" as const, path },
    llm: makeMockLLMConfig(),
    features: { autoLinking: false },
    worker: { manualWorker: true },
  };
}

function residence(city: string): WriteMemoryInput {
  return {
    layer: "personal_semantic",
    content: `I live in ${city}`,
    source: { authoritative: false, origin: "test", chain_depth: 1, extractor: "user_typed" },
    subject: "user:self",
    predicate: "residence.current",
    object: city,
    trustTier: 1,
    utteranceMode: "literal",
  };
}

test("claim aliases are isolated across users and tenants at claim-service and recall call sites", async () => {
  const path = join(tmpdir(), `nemos-review-alias-${process.pid}-${Date.now()}.db`);
  cleanup(path);

  let nemos = new Nemos(config(path, "tenant-a"));
  const alice = nemos.forUser("alice");
  const bob = nemos.forUser("bob");
  const aliceFact = await alice.write(residence("Fuzhou"));
  const bobFact = await bob.write(residence("Shanghai"));
  assert.equal(aliceFact.claim_key, bobFact.claim_key);

  const nextKey = `ck:2:${aliceFact.claim_key!.split(":").at(-1)}`;
  await alice.rekeyClaim(aliceFact.claim_key!, nextKey, "alice-only migration");
  assert.equal((await bob.recall("Where do I live?", { includeEvidence: false })).items[0]?.memory.id, bobFact.id);
  await nemos.close();

  nemos = new Nemos(config(path, "tenant-b"));
  const tenantB = nemos.forUser("alice");
  const tenantBFact = await tenantB.write(residence("Beijing"));
  assert.equal(tenantBFact.claim_key, aliceFact.claim_key);
  assert.equal((await tenantB.recall("Where do I live?", { includeEvidence: false })).items[0]?.memory.id, tenantBFact.id);
  await nemos.close();
  cleanup(path);
});
