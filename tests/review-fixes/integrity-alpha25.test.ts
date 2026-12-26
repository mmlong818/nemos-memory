import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { test } from "node:test";
import Database from "better-sqlite3";
import { Nemos, SqliteStorage, type Memory, type NemosConfig } from "../../src/index.js";

function tempDb(): string {
  return join(tmpdir(), `nemos-integrity-${randomUUID()}.db`);
}

function cleanup(path: string): void {
  for (const suffix of ["", "-wal", "-shm"]) rmSync(`${path}${suffix}`, { force: true });
}

function config(
  path: string,
  embed: (text: string) => Promise<Float32Array>,
  integrity: NonNullable<NonNullable<NemosConfig["features"]>["integrity"]> = {},
): NemosConfig {
  return {
    storage: { type: "sqlite", path },
    tenantId: "tenant-a",
    llm: { provider: "custom", name: "unused", chat: async () => '{"memories":[]}' },
    embedding: { provider: "custom", modelId: "integrity-model", dim: 2, embed },
    features: { integrity },
    worker: { manualWorker: true },
  };
}

test("alpha.25 sqlite archival embedding failure is degraded and restart recovery is idempotent", async () => {
  const path = tempDb();
  let open: Nemos | null = null;
  let fail = true;
  const calls: string[] = [];
  const embed = async (text: string): Promise<Float32Array> => {
    calls.push(text);
    if (fail) throw new Error("injected embedding outage");
    return new Float32Array([1, 0]);
  };
  try {
    const first = open = new Nemos(config(path, embed));
    const result = await first.forUser("alice").ingest("restart repair evidence", { skipAnalysis: true });
    assert.equal(first.getLifecycleStatus(result.archival.id)?.completed, false);
    assert.equal(first.getLifecycleStatus(result.archival.id)?.failed, true);
    assert.equal(first.forUser("alice").checkEmbeddingIntegrity().state, "degraded");
    await first.close();
    open = null;

    fail = false;
    const second = open = new Nemos(config(path, embed));
    await second.close();
    open = null;

    const callsAfterRecovery = calls.length;
    const third = open = new Nemos(config(path, embed));
    const health = third.forUser("alice").checkEmbeddingIntegrity();
    assert.equal(health.state, "healthy");
    assert.equal(third.getLifecycleStatus(result.archival.id)?.completed, true);
    const repair = await third.forUser("alice").repairEmbeddingIntegrity();
    assert.equal(repair.repaired, 0);
    assert.equal(repair.already_healthy, 0);
    assert.equal(calls.length, callsAfterRecovery, "healthy vectors must not be embedded or rewritten again");
    const integrity = third.raw().storage.getEmbeddingIntegrityRecord(
      "tenant-a", "alice", result.archival.id,
    );
    assert.equal(integrity?.status, "healthy");
    assert.ok(integrity?.recovered_at);
    await third.close();
    open = null;
  } finally {
    await open?.close();
    cleanup(path);
  }
});

test("alpha.25 explicit repair is user-isolated and never repairs a sibling user", async () => {
  const path = tempDb();
  let fail = true;
  const calls: string[] = [];
  const embed = async (text: string): Promise<Float32Array> => {
    calls.push(text);
    if (fail) throw new Error("injected outage");
    return new Float32Array([0, 1]);
  };
  try {
    const nemos = new Nemos(config(path, embed, { autoRepair: false }));
    await nemos.forUser("alice").ingest("alice private archival", { skipAnalysis: true });
    await nemos.forUser("bob").ingest("bob private archival", { skipAnalysis: true });
    fail = false;
    calls.length = 0;

    const repaired = await nemos.forUser("alice").repairEmbeddingIntegrity({ limit: 10 });
    assert.equal(repaired.repaired, 1);
    assert.deepEqual(calls, ["alice private archival"]);
    assert.equal(nemos.forUser("alice").checkEmbeddingIntegrity().state, "healthy");
    assert.equal(nemos.forUser("bob").checkEmbeddingIntegrity().state, "degraded");
    assert.equal(nemos.checkEmbeddingIntegrity().degraded, 1);
    await nemos.close();
  } finally {
    cleanup(path);
  }
});

test("alpha.25 disabled embeddings are explicit and strict zero auto retries makes no provider call", async () => {
  const disabledPath = tempDb();
  const zeroRetryPath = tempDb();
  try {
    const disabled = new Nemos({
      storage: { type: "sqlite", path: disabledPath },
      tenantId: "tenant-a",
      llm: { provider: "custom", chat: async () => '{"memories":[]}' },
      embedding: { provider: "none" },
      worker: { manualWorker: true },
    });
    const disabledResult = await disabled.forUser("alice").ingest("fts-only archival", { skipAnalysis: true });
    assert.equal(disabled.forUser("alice").checkEmbeddingIntegrity().state, "disabled");
    assert.equal(disabled.getLifecycleStatus(disabledResult.archival.id)?.completed, true);
    await disabled.close();

    let fail = true;
    let calls = 0;
    const embed = async (): Promise<Float32Array> => {
      calls += 1;
      if (fail) throw new Error("first attempt fails");
      return new Float32Array([1, 1]);
    };
    const first = new Nemos(config(zeroRetryPath, embed, { maxAutoRepairAttempts: 0 }));
    await first.forUser("alice").ingest("zero retry archival", { skipAnalysis: true });
    await first.close();
    assert.equal(calls, 1);

    fail = false;
    const second = new Nemos(config(zeroRetryPath, embed, { maxAutoRepairAttempts: 0 }));
    assert.equal(second.forUser("alice").checkEmbeddingIntegrity().state, "degraded");
    await second.close();
    assert.equal(calls, 1, "zero automatic retries must be exact across restart");
  } finally {
    cleanup(disabledPath);
    cleanup(zeroRetryPath);
  }
});

test("alpha.25 repair does not revive an inactive archival record", async () => {
  const path = tempDb();
  const now = "2026-07-25T00:00:00.000Z";
  const archival: Memory = {
    id: "archival_inactive",
    layer: "archival",
    type: "user",
    scope: "global",
    content: "inactive evidence",
    source: { kind: "user" },
    arousal: { score: 0, signals: [] },
    surprise: { score: 0, reason: "" },
    ownership: { kind: "user" },
    created_at: now,
    last_accessed: now,
    access_count: 0,
    stability: 1,
    schema_version: "0.7",
    generation: 0,
    belief_state: "invalidated",
  };
  try {
    const storage = new SqliteStorage(path);
    storage.insert("tenant-a", "alice", archival);
    storage.ensureEventMetadata({
      event_id: archival.id,
      tenant_id: "tenant-a",
      user_id: "alice",
      space_id: archival.scope,
      generation: 0,
      source_event_ids: [archival.id],
      created_at: now,
    });
    storage.close();

    let calls = 0;
    const nemos = new Nemos(config(path, async () => {
      calls += 1;
      return new Float32Array([1, 0]);
    }, { autoRepair: false }));
    const repair = await nemos.forUser("alice").repairEmbeddingIntegrity();
    assert.equal(repair.repaired, 0);
    assert.equal(repair.failed, 0);
    assert.equal(calls, 0);
    assert.equal(nemos.raw().storage.getEmbeddingMetadata(
      "tenant-a", "alice", "archival", archival.id,
    ), null);
    await nemos.close();
  } finally {
    cleanup(path);
  }
});

test("alpha.25 startup repair finds a tail gap after more than 25 healthy archival records", async () => {
  const path = tempDb();
  const calls: string[] = [];
  const embed = async (text: string): Promise<Float32Array> => {
    calls.push(text);
    return new Float32Array([1, 0]);
  };
  try {
    const first = new Nemos(config(path, embed));
    let tailId = "";
    for (let index = 0; index < 30; index += 1) {
      const result = await first.forUser("alice").ingest(`healthy archival ${index}`, { skipAnalysis: true });
      if (index === 29) tailId = result.archival.id;
    }
    await first.close();

    const db = new Database(path);
    db.prepare(`DELETE FROM nemos_embeddings WHERE record_id=? AND layer='archival'`).run(tailId);
    db.prepare(`UPDATE nemos_embedding_integrity SET status='degraded',last_error='injected tail gap'
      WHERE tenant_id='tenant-a' AND user_id='alice' AND event_id=?`).run(tailId);
    db.close();
    calls.length = 0;

    const second = new Nemos(config(path, embed, { startupRepairLimit: 25 }));
    await second.close();
    assert.deepEqual(calls, ["healthy archival 29"]);

    const third = new Nemos(config(path, embed, { autoRepair: false }));
    assert.equal(third.forUser("alice").checkEmbeddingIntegrity().state, "healthy");
    await third.close();
  } finally {
    cleanup(path);
  }
});

test("alpha.25 integrity state is keyed by tenant, user, and event id", () => {
  const path = tempDb();
  try {
    const storage = new SqliteStorage(path);
    const base = {
      tenant_id: "tenant-a",
      event_id: "same-event-id",
      model_id: "integrity-model",
      attempts: 1,
      updated_at: "2026-07-25T00:00:00.000Z",
      recovered_at: null,
      lease_owner: null,
      lease_until: null,
    } as const;
    storage.upsertEmbeddingIntegrityRecord({
      ...base, user_id: "alice", status: "degraded", last_error: "alice failure",
    });
    storage.upsertEmbeddingIntegrityRecord({
      ...base, user_id: "bob", status: "healthy", last_error: null,
    });
    assert.equal(storage.getEmbeddingIntegrityRecord("tenant-a", "alice", "same-event-id")?.status, "degraded");
    assert.equal(storage.getEmbeddingIntegrityRecord("tenant-a", "alice", "same-event-id")?.last_error, "alice failure");
    assert.equal(storage.getEmbeddingIntegrityRecord("tenant-a", "bob", "same-event-id")?.status, "healthy");
    assert.equal(storage.getEmbeddingIntegrityRecord("tenant-b", "alice", "same-event-id"), null);
    storage.close();
  } finally {
    cleanup(path);
  }
});

test("alpha.25 concurrent repair instances share a persisted lease", async () => {
  const path = tempDb();
  let fail = true;
  let successfulCalls = 0;
  const embed = async (): Promise<Float32Array> => {
    if (fail) throw new Error("seed failure");
    successfulCalls += 1;
    await new Promise((resolve) => setTimeout(resolve, 50));
    return new Float32Array([1, 0]);
  };
  let left: Nemos | null = null;
  let right: Nemos | null = null;
  try {
    const seed = new Nemos(config(path, embed, { autoRepair: false }));
    await seed.forUser("alice").ingest("concurrent repair archival", { skipAnalysis: true });
    await seed.close();
    fail = false;

    left = new Nemos(config(path, embed, { autoRepair: false }));
    right = new Nemos(config(path, embed, { autoRepair: false }));
    await Promise.all([
      left.forUser("alice").repairEmbeddingIntegrity(),
      right.forUser("alice").repairEmbeddingIntegrity(),
    ]);
    assert.equal(successfulCalls, 1);
    assert.equal(left.forUser("alice").checkEmbeddingIntegrity().state, "healthy");
    await left.close();
    left = null;
    await right.close();
    right = null;
  } finally {
    await left?.close();
    await right?.close();
    cleanup(path);
  }
});

test("alpha.25 archival integrity stays bounded away from explicit derived-vector gaps", async () => {
  const path = tempDb();
  let calls = 0;
  try {
    const nemos = new Nemos(config(path, async () => {
      calls += 1;
      throw new Error("derived vector failure");
    }, { autoRepair: false }));
    const derived = await nemos.forUser("alice").write({
      layer: "semantic",
      content: "explicit derived memory",
      source: { authoritative: false, origin: "test", chain_depth: 1 },
    });
    assert.equal(calls, 1);
    assert.equal(nemos.raw().storage.getEmbeddingMetadata(
      "tenant-a", "alice", "semantic", derived.id,
    ), null);
    const report = nemos.forUser("alice").checkEmbeddingIntegrity();
    assert.equal(report.checked, 0);
    assert.equal(report.state, "healthy");
    assert.equal(nemos.getLifecycleStatus(derived.id)?.completed, true);
    await nemos.close();
  } finally {
    cleanup(path);
  }
});
