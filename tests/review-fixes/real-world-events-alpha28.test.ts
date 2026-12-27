import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import {
  Nemos,
  SqliteStorage,
  type LLMConfig,
  type Memory,
  type MemoryPacket,
  type RealWorldObservationAccess,
} from "../../src/index.js";
import { visibilityKey } from "../../src/visibility.js";

type Backend = "memory" | "sqlite";

for (const backend of ["memory", "sqlite"] as const) {
  test(`${backend}: real-world observations are off by default`, async () => {
    await withNemos(backend, undefined, async (nemos) => {
      const result = await nemos.forUser("off-user").ingest("A source that remains on the old path.", {
        skipAnalysis: true,
      });
      const access = accessFor("off-user", result.archival);
      assert.deepEqual(nemos.raw().storage.listRealWorldObservations(access), []);
      assert.deepEqual(nemos.raw().storage.listRealWorldEventOperations(access), []);
    });
  });

  test(`${backend}: shadow observes synchronous and background commits without extra model calls`, async () => {
    const counter = { calls: 0 };
    await withNemos(backend, "shadow", async (nemos) => {
      const sync = await nemos.forUser("sync-user").ingest("Today the Alpha review completed.");
      const syncCalls = counter.calls;
      assert.equal(syncCalls, 1);
      const syncObservations = nemos.raw().storage.listRealWorldObservations(
        accessFor("sync-user", sync.archival),
      );
      assert.ok(syncObservations.length >= 1 + sync.derived.length);
      assert.equal(counter.calls, syncCalls);
      const sourceObservations = syncObservations.filter((item) => item.extractor === "nemos-source-shadow");
      assert.ok(sourceObservations.every((item) => item.asserted_event_type === "other"));
      assert.ok(sourceObservations.every((item) => Object.keys(item.asserted_attributes).length === 0));
      assert.ok(sourceObservations.every((item) => item.asserted_participants.length === 0));

      const handle = await nemos.forUser("background-user").ingest(
        "Today the Beta review completed.",
        { background: true },
      );
      const beforeBackground = nemos.raw().storage.listRealWorldObservations(
        accessFor("background-user", handle.archival),
      );
      assert.ok(beforeBackground.length >= 1, "archival observations must be committed before background extraction");
      assert.ok(beforeBackground.every((item) => item.source_memory_id === handle.archival.id));
      await nemos.runWorkerTick();
      assert.equal(counter.calls, 2);
      const status = await nemos.waitForIngest(handle.id, 1000);
      assert.equal(status.status, "completed");
      const backgroundObservations = nemos.raw().storage.listRealWorldObservations(
        accessFor("background-user", handle.archival),
      );
      assert.ok(backgroundObservations.length >= 2);
      assert.ok(backgroundObservations.every((item) => item.source_write_event_id === handle.archival.id));
    }, counter);
  });

  test(`${backend}: shadow writes are idempotent and namespace isolated`, async () => {
    await withNemos(backend, "shadow", async (nemos) => {
      const result = await nemos.forUser("owner").ingest("A private source.", { skipAnalysis: true });
      const storage = nemos.raw().storage;
      const access = accessFor("owner", result.archival);
      const [observation] = storage.listRealWorldObservations(access);
      const [operation] = storage.listRealWorldEventOperations(access);
      assert.ok(observation);
      assert.ok(operation);

      storage.insertRealWorldObservation(observation, operation);
      storage.insertRealWorldObservation(observation, operation);
      assert.equal(storage.listRealWorldObservations(access).length, 1);
      assert.equal(storage.listRealWorldEventOperations(access).length, 1);
      assert.equal(storage.getRealWorldObservation({ ...access, tenantId: "other-tenant" }, observation.id), null);
      assert.equal(storage.getRealWorldObservation({
        ...access,
        userId: "other-user",
        viewer: { userId: "other-user" },
      }, observation.id), null);
      assert.equal(observation.source_memory_id, result.archival.id);

      assert.throws(() => storage.insertRealWorldObservation(
        { ...observation, asserted_event_type: "visit" },
        operation,
      ), /idempotency key payload conflict/);
      assert.throws(() => storage.insertRealWorldObservation(
        observation,
        { ...operation, resolver_version: "conflicting-resolver" },
      ), /idempotency key payload conflict/);
    });
  });

  test(`${backend}: deletion retracts shadow metadata and leaves no copied content`, async () => {
    await withNemos(backend, "shadow", async (nemos) => {
      const user = nemos.forUser("delete-user");
      const result = await user.ingest("Today a confidential Gamma review completed.");
      const derived = result.derived[0];
      assert.ok(derived);
      await user.forget(derived.id);

      const access = accessFor("delete-user", result.archival);
      const active = nemos.raw().storage.listRealWorldObservations(access, {
        sourceMemoryId: derived.id,
      });
      const all = nemos.raw().storage.listRealWorldObservations(access, {
        sourceMemoryId: derived.id,
        includeRetracted: true,
      });
      assert.equal(active.length, 0);
      assert.equal(all.length, 0, "deleted sources must not remain publicly readable for audit");
      assert.equal(JSON.stringify(all).includes("confidential Gamma"), false);
      assert.equal(nemos.raw().storage.listRealWorldEventOperations(access)
        .some((item) => item.source_memory_id === derived.id), false);
    });
  });

  test(`${backend}: corrected derived sources are retracted across write events`, async () => {
    await withNemos(backend, "shadow", async (nemos) => {
      const user = nemos.forUser("correction-user");
      const original = await user.ingest("Today the original review completed.");
      const oldDerived = original.derived[0];
      assert.ok(oldDerived);
      nemos.raw().storage.updateMemoryBeliefState(
        "default",
        "correction-user",
        oldDerived.layer,
        oldDerived.id,
        "superseded",
        { invalidAt: new Date().toISOString(), correctedBy: "replacement" },
      );

      await user.ingest("Today the replacement review completed.");
      const access = accessFor("correction-user", original.archival);
      assert.equal(nemos.raw().storage.listRealWorldObservations(access, {
        sourceMemoryId: oldDerived.id,
      }).length, 0);
      const [retracted] = nemos.raw().storage.listRealWorldObservations(
        access,
        { sourceMemoryId: oldDerived.id, includeRetracted: true },
      );
      assert.ok(retracted?.retracted_at);
    });
  });

  test(`${backend}: reads require the exact space, visibility partition, and viewer`, async () => {
    await withNemos(backend, "shadow", async (nemos) => {
      const result = await nemos.forUser("partition-user").ingest("Partitioned source.", {
        skipAnalysis: true,
        scope: "project:alpha",
        visibility: { owner: { kind: "agent", id: "agent-a" } },
      });
      const authorized = accessFor("partition-user", result.archival, {
        userId: "partition-user",
        agentId: "agent-a",
      });
      const storage = nemos.raw().storage;
      const [observation] = storage.listRealWorldObservations(authorized);
      assert.ok(observation);
      assert.equal(storage.getRealWorldObservation(authorized, observation.id)?.id, observation.id);
      assert.deepEqual(storage.listRealWorldObservations({
        ...authorized,
        spaceId: "project:other",
      }), []);
      assert.deepEqual(storage.listRealWorldObservations({
        ...authorized,
        visibilityKey: JSON.stringify(["agent:agent-b", [], false]),
      }), []);
      assert.deepEqual(storage.listRealWorldObservations({
        ...authorized,
        viewer: { userId: "partition-user", agentId: "agent-b" },
      }), []);
      assert.deepEqual(storage.listRealWorldEventOperations({
        ...authorized,
        viewer: { userId: "partition-user", agentId: "agent-b" },
      }), []);

      const sensitive = await nemos.forUser("partition-user").ingest("Sensitive source.", {
        skipAnalysis: true,
        scope: "project:sensitive",
        scenario: "diary",
      });
      const sensitiveAccess = accessFor("partition-user", sensitive.archival);
      assert.deepEqual(storage.listRealWorldObservations(sensitiveAccess), []);
      assert.equal(storage.listRealWorldObservations({
        ...sensitiveAccess,
        includeSensitive: true,
      }).length, 1);
    });
  });

  test(`${backend}: deleting a write event retracts its full observation closure`, async () => {
    await withNemos(backend, "shadow", async (nemos) => {
      const result = await nemos.forUser("closure-user").ingest("Today the closure review completed.");
      const storage = nemos.raw().storage;
      const access = accessFor("closure-user", result.archival);
      const before = storage.listRealWorldObservations(access);
      assert.ok(before.length >= 1 + result.derived.length);
      assert.ok(before.some((item) => item.source_memory_id !== result.archival.id));

      assert.equal(storage.retractRealWorldObservationsBySource(
        "default",
        "closure-user",
        result.archival.id,
        new Date().toISOString(),
        "test-resolver",
      ), before.length);
      assert.deepEqual(storage.listRealWorldObservations(access), []);
      assert.equal(storage.listRealWorldObservations(access, { includeRetracted: true }).length, before.length);
      assert.equal(storage.listRealWorldEventOperations(access)
        .filter((item) => item.kind === "RETRACT_OBSERVATION").length, before.length);
    });
  });
}

test("sqlite: shadow observations survive reopen", async () => {
  const dir = await mkdtemp(join(tmpdir(), "nemos-rwe-reopen-"));
  const path = join(dir, "memory.db");
  try {
    const nemos = makeNemos("sqlite", path, "shadow", { calls: 0 });
    const result = await nemos.forUser("reopen-user").ingest("Persistent source.", {
      skipAnalysis: true,
    });
    await nemos.close();

    const storage = new SqliteStorage(path);
    try {
      const access = accessFor("reopen-user", result.archival);
      const observations = storage.listRealWorldObservations(access);
      assert.equal(observations.length, 1);
      assert.equal(observations[0]?.source_memory_id, result.archival.id);
      const operations = storage.listRealWorldEventOperations(access);
      assert.equal(operations.length, 1);
      storage.insertRealWorldObservation(observations[0]!, operations[0]!);
      assert.equal(storage.listRealWorldObservations(access).length, 1);
      assert.throws(() => storage.insertRealWorldObservation(
        { ...observations[0]!, asserted_event_type: "purchase" },
        operations[0]!,
      ), /idempotency key payload conflict/);
    } finally {
      storage.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("sqlite: deletion still clears shadow observations after reopening in off mode", async () => {
  const dir = await mkdtemp(join(tmpdir(), "nemos-rwe-off-delete-"));
  const path = join(dir, "memory.db");
  try {
    const shadow = makeNemos("sqlite", path, "shadow", { calls: 0 });
    const result = await shadow.forUser("off-delete-user").ingest("Today the removable review completed.");
    const derived = result.derived[0];
    assert.ok(derived);
    await shadow.close();

    const off = makeNemos("sqlite", path, undefined, { calls: 0 });
    await off.forUser("off-delete-user").forget(derived.id);
    await off.close();

    const db = new Database(path, { readonly: true });
    try {
      const row = db.prepare(`
        SELECT COUNT(*) AS count FROM real_world_observations
        WHERE tenant_id=? AND user_id=? AND source_memory_id=? AND retracted_at IS NULL
      `).get("default", "off-delete-user", derived.id) as { count: number };
      assert.equal(row.count, 0);
    } finally {
      db.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("shadow failure is isolated and old recall remains field-for-field equivalent", async () => {
  const off = makeNemos("memory", null, undefined, { calls: 0 });
  const shadow = makeNemos("memory", null, "shadow", { calls: 0 });
  try {
    const failingStorage = shadow.raw().storage;
    failingStorage.insertRealWorldObservation = () => {
      throw new Error("injected event storage failure");
    };

    const offResult = await off.forUser("parity-user").ingest("Today the Delta review completed.");
    const shadowResult = await shadow.forUser("parity-user").ingest("Today the Delta review completed.");
    assert.equal(offResult.derived.length, shadowResult.derived.length);

    const offPacket = await off.forUser("parity-user").recall("Delta review", {
      includeEvidence: true,
      minScore: 0,
      maxResults: 10,
    });
    const shadowPacket = await shadow.forUser("parity-user").recall("Delta review", {
      includeEvidence: true,
      minScore: 0,
      maxResults: 10,
    });
    assert.deepEqual(normalizePacket(shadowPacket), normalizePacket(offPacket));
  } finally {
    await Promise.all([off.close(), shadow.close()]);
  }
});

async function withNemos(
  backend: Backend,
  mode: "shadow" | undefined,
  run: (nemos: Nemos) => Promise<void>,
  counter = { calls: 0 },
): Promise<void> {
  const dir = backend === "sqlite" ? await mkdtemp(join(tmpdir(), "nemos-rwe-")) : null;
  const nemos = makeNemos(backend, dir ? join(dir, "memory.db") : null, mode, counter);
  try {
    await run(nemos);
  } finally {
    await nemos.close();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
}

function makeNemos(
  backend: Backend,
  path: string | null,
  mode: "shadow" | undefined,
  counter: { calls: number },
): Nemos {
  return new Nemos({
    storage: backend === "memory" ? { type: "memory" } : { type: "sqlite", path: path! },
    llm: deterministicLlm(counter),
    features: {
      doubleCheck: false,
      autoLinking: false,
      ...(mode ? { realWorldEvents: { mode } } : {}),
    },
    worker: { manualWorker: true },
  });
}

function deterministicLlm(counter: { calls: number }): LLMConfig {
  return {
    provider: "custom",
    name: "alpha28-observation-test",
    chat: async () => {
      counter.calls += 1;
      return JSON.stringify({
        archival: {
          arousal: { value: 0, signal_sources: [] },
          surprise: { value: 0, basis: "test" },
        },
        derived: [{
          layer: "episodic",
          content: "A review completed.",
          type: "meeting",
          source: { authoritative: false, origin: "test", chain_depth: 1 },
          arousal: { value: 0, signal_sources: [] },
          surprise: { value: 0, basis: "test" },
        }],
      });
    },
  };
}

function normalizeTimestamps(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalizeTimestamps);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, item]) => [
    key,
    key.endsWith("_at") ? "timestamp" : normalizeTimestamps(item),
  ]));
}

function normalizePacket(packet: MemoryPacket): unknown {
  const labels = new Map(packet.items.map((item) => [
    item.memory.id,
    `${item.memory.layer}:${item.memory.content}`,
  ]));
  const normalizeId = (id: string | undefined) => id ? labels.get(id) ?? "external" : null;
  return normalizeTimestamps({
    ...packet,
    trace_id: undefined,
    items: packet.items.map((item) => ({
      ...item,
      memory: {
        ...item.memory,
        id: normalizeId(item.memory.id),
        archival_ref: normalizeId(item.memory.archival_ref),
        source_event_ids: item.memory.source_event_ids?.map((id) => normalizeId(id)),
        created_at: "timestamp",
        last_accessed: "timestamp",
      },
    })),
    supplemental_evidence: packet.supplemental_evidence?.map((memory) => ({
      ...memory,
      id: normalizeId(memory.id),
      created_at: "timestamp",
      last_accessed: "timestamp",
    })),
  });
}

function accessFor(
  userId: string,
  memory: Memory,
  viewer: RealWorldObservationAccess["viewer"] = { userId },
): RealWorldObservationAccess {
  return {
    tenantId: "default",
    userId,
    spaceId: memory.scope,
    visibilityKey: visibilityKey(memory, userId),
    viewer,
  };
}
