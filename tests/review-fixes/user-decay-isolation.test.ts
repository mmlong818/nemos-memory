import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { test } from "node:test";
import { Nemos, type LLMConfig } from "../../src/index.js";

const DAY_MS = 24 * 60 * 60 * 1000;

function semanticLlm(): LLMConfig {
  return {
    provider: "custom",
    name: "decay-review-llm",
    chat: async (_system, user) => JSON.stringify({
      archival: {
        arousal: { value: 0, signal_sources: [] },
        surprise: { value: 0, basis: "test" },
      },
      derived: [
        {
          layer: "semantic",
          content: `derived:${user.slice(-24)}`,
          type: "project",
          source: { authoritative: false, origin: "review-test", chain_depth: 1 },
          arousal: { value: 0, signal_sources: [] },
          surprise: { value: 0, basis: "test" },
        },
      ],
    }),
  };
}

function config(path: string, tenantId: string) {
  return {
    storage: { type: "sqlite" as const, path },
    tenantId,
    llm: semanticLlm(),
    features: {
      doubleCheck: false,
      autoLinking: false,
      decay: { enabled: true, coldDormancyDays: 0, coldThreshold: 1.1, scanIntervalMs: 0 },
    },
    worker: { manualWorker: true },
  };
}

test("UserMemory.runDecayScan only cools the calling tenant and user", async () => {
  const dir = await mkdtemp(join(tmpdir(), "nemos-review-decay-"));
  const path = join(dir, "shared.db");
  const tenantA = new Nemos(config(path, "tenant-a"));
  const tenantB = new Nemos(config(path, "tenant-b"));
  try {
    const alice = tenantA.forUser("alice");
    const bob = tenantA.forUser("bob");
    const carol = tenantB.forUser("carol");
    await alice.ingest("alice decay candidate");
    await bob.ingest("bob decay candidate");
    await carol.ingest("carol decay candidate");

    const result = await alice.runDecayScan(Date.now() + 100 * DAY_MS);

    assert.ok(result.scanned > 0);
    assert.ok((await alice.listCold()).length > 0, "calling user should be cooled");
    assert.equal((await bob.listCold()).length, 0, "same-tenant other user must remain untouched");
    assert.equal((await carol.listCold()).length, 0, "other tenant must remain untouched");
  } finally {
    await tenantB.close();
    await tenantA.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("worker timer maintenance decays all users in its tenant, never the whole database", async () => {
  const dir = await mkdtemp(join(tmpdir(), "nemos-review-instance-decay-"));
  const path = join(dir, "shared.db");
  const tenantA = new Nemos(config(path, "tenant-a"));
  const tenantB = new Nemos(config(path, "tenant-b"));
  try {
    const alice = tenantA.forUser("alice");
    const bob = tenantA.forUser("bob");
    const carol = tenantB.forUser("carol");
    await alice.ingest("alice tenant maintenance candidate");
    await bob.ingest("bob tenant maintenance candidate");
    await carol.ingest("carol other tenant candidate");

    await tenantA.runWorkerTick();

    assert.ok((await alice.listCold()).length > 0);
    assert.ok((await bob.listCold()).length > 0);
    assert.equal((await carol.listCold()).length, 0);
    assert.throws(
      () => tenantA.workerHandle().runDecayScanNow(Date.now() + 100 * DAY_MS, { tenantId: "tenant-b" }),
      /must match the worker tenant/,
    );
  } finally {
    await tenantB.close();
    await tenantA.close();
    await rm(dir, { recursive: true, force: true });
  }
});
