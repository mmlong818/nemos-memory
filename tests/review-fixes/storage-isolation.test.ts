import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { InMemoryStorage, SqliteStorage } from "../../src/storage.js";
import type { Layer, Memory, MemoryOperation } from "../../src/types.js";

type TestStorage = InMemoryStorage | SqliteStorage;

const BACKENDS = [
  {
    name: "memory",
    open: (): { storage: TestStorage; cleanup: () => void } => ({
      storage: new InMemoryStorage(),
      cleanup: () => undefined,
    }),
  },
  {
    name: "sqlite",
    open: (): { storage: TestStorage; cleanup: () => void } => {
      const dir = mkdtempSync(join(tmpdir(), "nemos-storage-review-"));
      const storage = new SqliteStorage(join(dir, "storage.db"));
      return {
        storage,
        cleanup: () => {
          storage.close();
          rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
        },
      };
    },
  },
] as const;

function memory(id: string, content: string, layer: Layer = "semantic", timestamp = "2026-01-01T00:00:00.000Z"): Memory {
  return {
    id,
    layer,
    type: "user",
    scope: "global",
    content,
    source: { authoritative: false, kind: "derived", origin: "test", chain_depth: 1 },
    arousal: { value: 0, signal_sources: [] },
    surprise: { value: 0, basis: "test" },
    ownership: { kind: "self", consent_status: "implicit" },
    created_at: timestamp,
    last_accessed: timestamp,
    access_count: 0,
    stability: 1,
    schema_version: "0.7.5",
  };
}

function queueRow(id: string, tenantId: string, userId: string, createdAt: string) {
  return {
    id,
    tenant_id: tenantId,
    user_id: userId,
    archival_id: `arch_${id}`,
    scope: "global",
    content: id,
    scenario_json: null,
    origin_agent: null,
    content_date: null,
    perspectives_json: null,
    status: "queued" as const,
    attempts: 0,
    last_error: null,
    created_at: createdAt,
  };
}

function operation(id: string, tenantId: string, userId: string, claimKey: string): MemoryOperation {
  return {
    id,
    tenant_id: tenantId,
    user_id: userId,
    space_id: "global",
    claim_key: claimKey,
    kind: "REKEY",
    subject_memory_ids: [],
    source_event_id: `event_${id}`,
    reason: "test",
    created_at: "2026-01-01T00:00:00.000Z",
  };
}

for (const backend of BACKENDS) {
  test(`${backend.name}: queue operations honor tenant and user namespaces before selection`, () => {
    const { storage, cleanup } = backend.open();
    try {
      storage.enqueueIngest(queueRow("a_alice", "tenant-a", "alice", "2026-01-01T00:00:00.000Z"));
      storage.enqueueIngest(queueRow("b_bob", "tenant-b", "bob", "2026-01-01T00:00:01.000Z"));
      storage.enqueueIngest(queueRow("a_bob", "tenant-a", "bob", "2026-01-01T00:00:02.000Z"));

      assert.equal(storage.takeNextQueued("2026-01-02T00:00:00.000Z", { tenantId: "tenant-b" })?.id, "b_bob");
      assert.equal(storage.takeNextQueued("2026-01-02T00:00:00.000Z", { tenantId: "tenant-a", userId: "bob" })?.id, "a_bob");
      assert.equal(storage.getQueueRow("a_alice", { tenantId: "tenant-b" }), null);
      storage.updateQueueStatus("a_alice", { status: "failed" }, { tenantId: "tenant-b" });
      assert.equal(storage.getQueueRow("a_alice", { tenantId: "tenant-a", userId: "alice" })?.status, "queued");

      storage.updateQueueStatus("a_alice", { status: "analyzing" }, { tenantId: "tenant-a", userId: "alice" });
      assert.equal(storage.resetStaleAnalyzing(0, { tenantId: "tenant-b" }), 1);
      assert.equal(storage.getQueueRow("a_alice", { tenantId: "tenant-a" })?.status, "analyzing");
      assert.equal(storage.resetStaleAnalyzing(0, { tenantId: "tenant-a", userId: "alice" }), 1);
    } finally {
      cleanup();
    }
  });

  test(`${backend.name}: claim aliases are isolated for same key across tenants and users`, () => {
    const { storage, cleanup } = backend.open();
    try {
      storage.insertMemoryOperation(operation("op-alice", "tenant-a", "alice", "ck:new-alice"));
      storage.insertMemoryOperation(operation("op-bob", "tenant-a", "bob", "ck:new-bob"));
      storage.insertMemoryOperation(operation("op-other", "tenant-b", "alice", "ck:new-other"));
      storage.recordClaimKeyAlias("ck:old", "ck:new-alice", "op-alice", "2026-01-01T00:00:00.000Z", { tenantId: "tenant-a", userId: "alice" });
      storage.recordClaimKeyAlias("ck:old", "ck:new-bob", "op-bob", "2026-01-01T00:00:00.000Z", { tenantId: "tenant-a", userId: "bob" });
      storage.recordClaimKeyAlias("ck:old", "ck:new-other", "op-other", "2026-01-01T00:00:00.000Z", { tenantId: "tenant-b", userId: "alice" });
      storage.upsertClaimEntry({
        tenant_id: "tenant-a", user_id: "bob", space_id: "global", claim_key: "ck:new-bob",
        memory_id: "bob-memory", layer: "personal_semantic", canonical_object_hash: "hash-bob",
        event_seq: 1, valid_from: null, trust_tier: 1, status: "active",
        updated_at: "2026-01-01T00:00:00.000Z",
      });

      assert.equal(storage.resolveCanonicalClaimKey("ck:old", { tenantId: "tenant-a", userId: "alice" }), "ck:new-alice");
      assert.equal(storage.resolveCanonicalClaimKey("ck:old", { tenantId: "tenant-a", userId: "bob" }), "ck:new-bob");
      assert.equal(storage.resolveCanonicalClaimKey("ck:old", { tenantId: "tenant-b", userId: "alice" }), "ck:new-other");
      assert.equal(storage.resolveCanonicalClaimKey("ck:old"), "ck:old", "unscoped resolution must not consume owned aliases");
      assert.deepEqual(
        storage.listClaimEntries("tenant-a", "bob", "global", "ck:old").map((entry) => entry.memory_id),
        ["bob-memory"],
      );

      storage.insertMemoryOperation(operation("op-unique", "tenant-a", "alice", "ck:unique-new"));
      storage.recordClaimKeyAlias("ck:unique-old", "ck:unique-new", "op-unique", "2026-01-01T00:00:00.000Z", { tenantId: "tenant-a", userId: "alice" });
      assert.equal(storage.resolveCanonicalClaimKey("ck:unique-old"), "ck:unique-new", "admin compatibility is allowed only when unambiguous");
    } finally {
      cleanup();
    }
  });

  test(`${backend.name}: decay candidates are namespace-filtered before limit`, () => {
    const { storage, cleanup } = backend.open();
    try {
      storage.insert("tenant-a", "alice", memory("a", "a", "semantic", "2026-01-01T00:00:00.000Z"));
      storage.insert("tenant-b", "bob", memory("b", "b", "semantic", "2026-01-01T00:00:01.000Z"));
      storage.insert("tenant-a", "bob", memory("c", "c", "semantic", "2026-01-01T00:00:02.000Z"));
      assert.deepEqual(storage.listDecayCandidates(1, { tenantId: "tenant-b" }).map((row) => row.id), ["b"]);
      assert.deepEqual(storage.listDecayCandidates(1, { tenantId: "tenant-a", userId: "bob" }).map((row) => row.id), ["c"]);
    } finally {
      cleanup();
    }
  });

  test(`${backend.name}: listAll returns more than the former per-layer cap without crossing users`, () => {
    const { storage, cleanup } = backend.open();
    try {
      for (let index = 0; index < 1001; index += 1) {
        storage.insert("tenant-a", "alice", memory(`m-${index.toString().padStart(4, "0")}`, `memory ${index}`));
      }
      storage.insert("tenant-a", "bob", memory("bob-only", "must stay isolated"));
      const all = storage.listAll("tenant-a", "alice");
      assert.equal(all.length, 1001);
      assert.equal(all.some((item) => item.id === "bob-only"), false);
      assert.equal(new Set(all.map((item) => item.id)).size, 1001);
    } finally {
      cleanup();
    }
  });

  test(`${backend.name}: time search compares equivalent offsets by epoch`, () => {
    const { storage, cleanup } = backend.open();
    try {
      const exact = memory("offset", "offset timestamp", "episodic", "2026-01-01 08:00:00+08:00");
      exact.event_at = "2026-01-01T08:00:00+08:00";
      storage.insert("tenant-a", "alice", exact);
      storage.insert("tenant-a", "alice", memory("legacy", "legacy UTC timestamp", "episodic", "2026-01-01 00:00:00"));
      const results = storage.searchByTime(
        "tenant-a",
        "alice",
        { from: "2026-01-01T00:00:00.000Z", to: "2026-01-01T00:00:00.000Z" },
        ["episodic"],
        undefined,
        10,
      );
      assert.deepEqual(results.map((item) => item.id).sort(), ["legacy", "offset"]);
    } finally {
      cleanup();
    }
  });

  test(`${backend.name}: conservative CJK tokens recall fact and evidence without common-word domination`, () => {
    const { storage, cleanup } = backend.open();
    try {
      storage.insert("tenant-a", "alice", memory("fact", "我最喜欢的运动是羽毛球", "personal_semantic"));
      storage.insert("tenant-a", "alice", memory("evidence", "聊天原文：我最喜欢的运动一直是羽毛球", "archival"));
      storage.insert("tenant-a", "alice", memory("noise", "我喜欢安静的早晨", "personal_semantic"));
      storage.insert("tenant-a", "bob", memory("bob", "我最喜欢的运动是游泳", "personal_semantic"));

      const results = storage.searchFts(
        "tenant-a",
        "alice",
        "我最喜欢什么运动",
        ["personal_semantic", "archival"],
        undefined,
        10,
        { includeSensitive: true },
      );
      assert.deepEqual(results.slice(0, 2).map((item) => item.id).sort(), ["evidence", "fact"]);
      assert.equal(results.some((item) => item.id === "bob"), false);
      assert.ok(results.findIndex((item) => item.id === "noise") > 1 || !results.some((item) => item.id === "noise"));
    } finally {
      cleanup();
    }
  });
}

test("sqlite: legacy global claim aliases migrate to their operation owner and remain stable across restart", () => {
  const dir = mkdtempSync(join(tmpdir(), "nemos-alias-migration-"));
  const dbPath = join(dir, "legacy.db");
  try {
    const legacy = new Database(dbPath);
    legacy.exec(`
      CREATE TABLE nemos_memory_operations (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, user_id TEXT NOT NULL,
        space_id TEXT NOT NULL, claim_key TEXT, kind TEXT NOT NULL,
        subject_memory_ids_json TEXT NOT NULL, source_event_id TEXT NOT NULL,
        reason TEXT NOT NULL, created_at TEXT NOT NULL
      );
      CREATE TABLE nemos_claim_key_aliases (
        old_claim_key TEXT PRIMARY KEY, canonical_claim_key TEXT NOT NULL,
        operation_id TEXT NOT NULL, created_at TEXT NOT NULL
      );
    `);
    legacy.prepare(`INSERT INTO nemos_memory_operations VALUES (?,?,?,?,?,?,?,?,?,?)`).run(
      "op-owned", "tenant-a", "alice", "global", "ck:new", "REKEY", "[]", "event-1", "test", "2026-01-01T00:00:00.000Z",
    );
    legacy.prepare(`INSERT INTO nemos_claim_key_aliases VALUES (?,?,?,?)`).run(
      "ck:owned-old", "ck:new", "op-owned", "2026-01-01T00:00:00.000Z",
    );
    legacy.prepare(`INSERT INTO nemos_claim_key_aliases VALUES (?,?,?,?)`).run(
      "ck:orphan-old", "ck:orphan-new", "missing-op", "2026-01-01T00:00:00.000Z",
    );
    legacy.close();

    for (let open = 0; open < 2; open += 1) {
      const storage = new SqliteStorage(dbPath);
      assert.equal(storage.resolveCanonicalClaimKey("ck:owned-old", { tenantId: "tenant-a", userId: "alice" }), "ck:new");
      assert.equal(storage.resolveCanonicalClaimKey("ck:owned-old", { tenantId: "tenant-a", userId: "bob" }), "ck:owned-old");
      assert.equal(storage.resolveCanonicalClaimKey("ck:orphan-old", { tenantId: "tenant-a", userId: "alice" }), "ck:orphan-old");
      storage.close();
    }

    const migrated = new Database(dbPath, { readonly: true });
    const rows = migrated.prepare(`SELECT tenant_id,user_id,old_claim_key FROM nemos_claim_key_aliases ORDER BY old_claim_key`).all() as Array<Record<string, unknown>>;
    assert.deepEqual(rows, [
      { tenant_id: null, user_id: null, old_claim_key: "ck:orphan-old" },
      { tenant_id: "tenant-a", user_id: "alice", old_claim_key: "ck:owned-old" },
    ]);
    migrated.close();
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
