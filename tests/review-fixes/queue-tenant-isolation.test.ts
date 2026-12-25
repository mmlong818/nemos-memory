import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { test } from "node:test";
import { Nemos, type LLMConfig } from "../../src/index.js";

function recordingLlm(calls: string[]): LLMConfig {
  return {
    provider: "custom",
    name: "recording-review-llm",
    chat: async (_system, user) => {
      calls.push(user);
      return JSON.stringify({
        archival: {
          arousal: { value: 0, signal_sources: [] },
          surprise: { value: 0, basis: "test" },
        },
        derived: [
          {
            layer: "semantic",
            content: "review-derived",
            type: "project",
            source: { authoritative: false, origin: "review-test", chain_depth: 1 },
            arousal: { value: 0, signal_sources: [] },
            surprise: { value: 0, basis: "test" },
          },
        ],
      });
    },
  };
}

function config(path: string, tenantId: string, calls: string[]) {
  return {
    storage: { type: "sqlite" as const, path },
    tenantId,
    llm: recordingLlm(calls),
    features: { doubleCheck: false, autoLinking: false },
    worker: { manualWorker: true },
  };
}

test("worker only claims and exposes queue rows from its own tenant", async () => {
  const dir = await mkdtemp(join(tmpdir(), "nemos-review-queue-"));
  const path = join(dir, "shared.db");
  const callsA: string[] = [];
  const callsB: string[] = [];
  const tenantA = new Nemos(config(path, "tenant-a", callsA));
  const tenantB = new Nemos(config(path, "tenant-b", callsB));
  try {
    const handle = await tenantA.forUser("alice").ingest("tenant A private text", { background: true });

    await tenantB.runWorkerTick();

    assert.equal(callsB.length, 0, "tenant B LLM must never receive tenant A source text");
    assert.equal(tenantB.workerHandle().getStatus(handle.id), null, "tenant B worker must not expose tenant A queue state");
    assert.deepEqual(tenantB.workerHandle().listPending("tenant-a", "alice"), []);
    assert.equal((await tenantA.forUser("alice").getIngestStatus(handle.id))?.status, "queued");

    await tenantA.runWorkerTick();
    assert.equal(callsA.length, 1);
    assert.match(callsA[0]!, /tenant A private text/);
    assert.equal((await tenantA.forUser("alice").getIngestStatus(handle.id))?.status, "completed");
    assert.equal((await tenantA.forUser("alice").listByLayer("semantic")).length, 1);
    assert.equal((await tenantB.forUser("alice").listByLayer("semantic")).length, 0);
  } finally {
    await tenantB.close();
    await tenantA.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("worker startup recovery cannot reset another tenant's analyzing row", async () => {
  const dir = await mkdtemp(join(tmpdir(), "nemos-review-recovery-"));
  const path = join(dir, "shared.db");
  const tenantA = new Nemos(config(path, "tenant-a", []));
  let tenantB: Nemos | undefined;
  try {
    const handle = await tenantA.forUser("alice").ingest("in-flight private text", { background: true });
    tenantA.raw().storage.updateQueueStatus(handle.id, { status: "analyzing" });

    tenantB = new Nemos(config(path, "tenant-b", []));

    assert.equal(tenantA.raw().storage.getQueueRow(handle.id)?.status, "analyzing");
    assert.equal(tenantB.workerHandle().getStatus(handle.id), null);
  } finally {
    await tenantB?.close();
    await tenantA.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a tenant worker can process queued jobs for multiple users in that tenant", async () => {
  const dir = await mkdtemp(join(tmpdir(), "nemos-review-multi-user-"));
  const path = join(dir, "shared.db");
  const producerCalls: string[] = [];
  const workerCalls: string[] = [];
  const producer = new Nemos(config(path, "tenant-a", producerCalls));
  const worker = new Nemos(config(path, "tenant-a", workerCalls));
  try {
    const alice = await producer.forUser("alice").ingest("alice same-tenant job", { background: true });
    const bob = await producer.forUser("bob").ingest("bob same-tenant job", { background: true });

    await worker.runWorkerTick();
    await worker.runWorkerTick();

    assert.equal(workerCalls.length, 2);
    assert.ok(workerCalls.some((input) => input.includes("alice same-tenant job")));
    assert.ok(workerCalls.some((input) => input.includes("bob same-tenant job")));
    assert.equal((await producer.forUser("alice").getIngestStatus(alice.id))?.status, "completed");
    assert.equal((await producer.forUser("bob").getIngestStatus(bob.id))?.status, "completed");
    assert.equal((await producer.forUser("alice").listByLayer("semantic")).length, 1);
    assert.equal((await producer.forUser("bob").listByLayer("semantic")).length, 1);
  } finally {
    await worker.close();
    await producer.close();
    await rm(dir, { recursive: true, force: true });
  }
});
