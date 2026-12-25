import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import {
  Nemos,
  SCHEMA_VERSION,
  type LLMConfig,
  type Memory,
  type NemosConfig,
  type WriteMemoryInput,
} from "../../src/index.js";

const DEFAULT_SCOPE = "acceptance-space";

function emptyExtractionLlm(calls: string[], failFirst = false): LLMConfig {
  let failed = false;
  return {
    provider: "custom",
    name: "integration-acceptance-llm",
    chat: async (_system, user) => {
      calls.push(user);
      if (failFirst && !failed) {
        failed = true;
        throw new Error("acceptance injected extraction failure");
      }
      return JSON.stringify({
        archival: {
          arousal: { value: 0, signal_sources: [] },
          surprise: { value: 0, basis: "acceptance" },
        },
        derived: [],
      });
    },
  };
}

function sqliteConfig(path: string, tenantId: string, llm: LLMConfig): NemosConfig {
  return {
    storage: { type: "sqlite", path },
    tenantId,
    defaultScope: DEFAULT_SCOPE,
    llm,
    features: { doubleCheck: false, autoLinking: false },
    worker: { manualWorker: true, maxAttempts: 2, analyzingLeaseMs: 1_000 },
  };
}

function residence(city: string): WriteMemoryInput {
  return {
    layer: "personal_semantic",
    content: `I live in ${city}`,
    source: {
      authoritative: false,
      origin: "integration-acceptance",
      chain_depth: 1,
      extractor: "user_typed",
    },
    subject: "user:self",
    predicate: "residence.current",
    object: city,
    trustTier: 1,
    utteranceMode: "literal",
  };
}

function exportMemory(id: string, content: string): Memory {
  const timestamp = "2026-07-20T00:00:00.000Z";
  return {
    id,
    layer: "semantic",
    type: "project",
    scope: DEFAULT_SCOPE,
    content,
    source: {
      authoritative: false,
      kind: "derived",
      origin: "integration-acceptance",
      chain_depth: 1,
    },
    arousal: { value: 0, signal_sources: [] },
    surprise: { value: 0, basis: "acceptance" },
    ownership: { kind: "self", consent_status: "implicit" },
    created_at: timestamp,
    last_accessed: timestamp,
    access_count: 0,
    stability: 1,
    schema_version: SCHEMA_VERSION,
    generation: 1,
  };
}

test("shared SQLite keeps default-scope background recovery and retries tenant-private end to end", async () => {
  const dir = await mkdtemp(join(tmpdir(), "nemos-integration-queue-"));
  const path = join(dir, "shared.db");
  const tenantACalls: string[] = [];
  const tenantBCalls: string[] = [];
  const tenantALlm = emptyExtractionLlm(tenantACalls, true);
  const tenantBLlm = emptyExtractionLlm(tenantBCalls);
  let tenantA: Nemos | undefined = new Nemos(sqliteConfig(path, "tenant-a", tenantALlm));
  let tenantB: Nemos | undefined;
  try {
    const contentDate = "2026-07-20T08:30:00+08:00";
    const handleA = await tenantA.forUser("same-user").ingest("我最喜欢的颜色是绿色。", {
      background: true,
      contentDate,
    });
    tenantA.raw().storage.updateQueueStatus(
      handleA.id,
      { status: "analyzing" },
      { tenantId: "tenant-a" },
    );
    await tenantA.close();
    tenantA = undefined;

    const legacyClock = new Database(path);
    legacyClock.prepare("UPDATE ingest_queue SET updated_at = ? WHERE id = ?")
      .run("2000-01-01T00:00:00.000Z", handleA.id);
    legacyClock.close();

    tenantB = new Nemos(sqliteConfig(path, "tenant-b", tenantBLlm));
    const tenantBUser = tenantB.forUser("same-user");
    assert.equal(await tenantBUser.getIngestStatus(handleA.id), null);

    const handleB = await tenantBUser.ingest("我最喜欢的颜色是蓝色。", {
      background: true,
      contentDate,
    });
    await tenantB.runWorkerTick();
    assert.equal(tenantBCalls.length, 1);
    assert.match(tenantBCalls[0]!, /蓝色/);
    assert.equal((await tenantBUser.getIngestStatus(handleB.id))?.status, "completed");

    const statusProbe = new Database(path, { readonly: true });
    const tenantAStatus = statusProbe.prepare("SELECT status FROM ingest_queue WHERE id = ?")
      .get(handleA.id) as { status: string };
    statusProbe.close();
    assert.equal(tenantAStatus.status, "analyzing", "tenant B startup must not recover tenant A's expired lease");

    tenantA = new Nemos(sqliteConfig(path, "tenant-a", tenantALlm));
    const tenantAUser = tenantA.forUser("same-user");
    const tenantAOtherUser = tenantA.forUser("other-user");
    assert.equal(
      await tenantAOtherUser.getIngestStatus(handleA.id),
      null,
      "a UserMemory handle must not expose another user's ingest status",
    );
    assert.equal((await tenantAUser.getIngestStatus(handleA.id))?.status, "queued");

    await tenantA.runWorkerTick();
    assert.equal((await tenantAUser.getIngestStatus(handleA.id))?.status, "queued");
    assert.equal(tenantACalls.length, 1);

    tenantA.raw().storage.updateQueueStatus(
      handleA.id,
      { next_attempt_at: "2000-01-01T00:00:00.000Z" },
      { tenantId: "tenant-a" },
    );
    await tenantB.runWorkerTick();
    assert.equal(tenantBCalls.length, 1, "tenant B must not consume tenant A's ready retry");
    assert.equal((await tenantAUser.getIngestStatus(handleA.id))?.status, "queued");

    await tenantA.runWorkerTick();
    assert.equal((await tenantAUser.getIngestStatus(handleA.id))?.status, "completed");
    assert.equal(tenantACalls.length, 2);
    assert.match(tenantACalls[1]!, /绿色/);

    const tenantAColors = await tenantAUser.listByLayer("personal_semantic", { scope: DEFAULT_SCOPE });
    const tenantBColors = await tenantBUser.listByLayer("personal_semantic", { scope: DEFAULT_SCOPE });
    assert.equal(tenantAColors.length, 1);
    assert.equal(tenantBColors.length, 1);
    assert.equal(tenantAColors[0]!.event_at, contentDate);
    assert.equal(tenantBColors[0]!.event_at, contentDate);
    assert.match(tenantAColors[0]!.content, /绿色/);
    assert.match(tenantBColors[0]!.content, /蓝色/);

    const tenantARecall = await tenantAUser.recall("我最喜欢什么颜色", { includeEvidence: false });
    const tenantBRecall = await tenantBUser.recall("我最喜欢什么颜色", { includeEvidence: false });
    assert.ok(tenantARecall.items.some((item) => /绿色/.test(item.memory.content)));
    assert.ok(tenantARecall.items.every((item) => !/蓝色/.test(item.memory.content)));
    assert.ok(tenantBRecall.items.some((item) => /蓝色/.test(item.memory.content)));
    assert.ok(tenantBRecall.items.every((item) => !/绿色/.test(item.memory.content)));
  } finally {
    await tenantB?.close();
    await tenantA?.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("opening a legacy global alias DB assigns the alias only to its operation owner", async () => {
  const dir = await mkdtemp(join(tmpdir(), "nemos-integration-alias-"));
  const path = join(dir, "legacy.db");
  const llm = emptyExtractionLlm([]);
  let nemos: Nemos | undefined;
  try {
    nemos = new Nemos(sqliteConfig(path, "tenant-a", llm));
    const aliceFact = await nemos.forUser("alice").write(residence("Fuzhou"));
    const bobFact = await nemos.forUser("bob").write(residence("Shanghai"));
    assert.equal(aliceFact.claim_key, bobFact.claim_key);
    const oldKey = aliceFact.claim_key!;
    const nextKey = `ck:2:${oldKey.split(":").at(-1)}`;
    await nemos.forUser("alice").rekeyClaim(oldKey, nextKey, "acceptance migration");
    await nemos.close();
    nemos = undefined;

    nemos = new Nemos(sqliteConfig(path, "tenant-b", llm));
    const tenantBFact = await nemos.forUser("alice").write(residence("Beijing"));
    assert.equal(tenantBFact.claim_key, oldKey);
    await nemos.close();
    nemos = undefined;

    const legacy = new Database(path);
    legacy.exec(`
      DROP INDEX IF EXISTS idx_claim_alias_namespace_key;
      DROP INDEX IF EXISTS idx_claim_alias_operation;
      ALTER TABLE nemos_claim_key_aliases RENAME TO nemos_claim_key_aliases_scoped;
      CREATE TABLE nemos_claim_key_aliases (
        old_claim_key TEXT PRIMARY KEY,
        canonical_claim_key TEXT NOT NULL,
        operation_id TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      INSERT INTO nemos_claim_key_aliases
        (old_claim_key,canonical_claim_key,operation_id,created_at)
      SELECT old_claim_key,canonical_claim_key,operation_id,created_at
        FROM nemos_claim_key_aliases_scoped
       WHERE tenant_id='tenant-a' AND user_id='alice';
      DROP TABLE nemos_claim_key_aliases_scoped;
    `);
    legacy.close();

    nemos = new Nemos(sqliteConfig(path, "tenant-a", llm));
    const aliceRecall = await nemos.forUser("alice").recall("Where do I live?", { includeEvidence: false });
    const bobRecall = await nemos.forUser("bob").recall("Where do I live?", { includeEvidence: false });
    assert.ok(aliceRecall.items.some((item) => item.memory.id === aliceFact.id));
    assert.ok(bobRecall.items.some((item) => item.memory.id === bobFact.id));
    assert.ok(bobRecall.items.every((item) => item.memory.id !== aliceFact.id));
    await nemos.close();
    nemos = undefined;

    nemos = new Nemos(sqliteConfig(path, "tenant-b", llm));
    const tenantBRecall = await nemos.forUser("alice").recall("Where do I live?", { includeEvidence: false });
    assert.ok(tenantBRecall.items.some((item) => item.memory.id === tenantBFact.id));
    assert.ok(tenantBRecall.items.every((item) => item.memory.id !== aliceFact.id));
    await nemos.close();
    nemos = undefined;

    const migrated = new Database(path, { readonly: true });
    const owner = migrated.prepare(`
      SELECT tenant_id, user_id, old_claim_key
        FROM nemos_claim_key_aliases
       WHERE old_claim_key = ?
    `).get(oldKey) as { tenant_id: string | null; user_id: string | null; old_claim_key: string };
    migrated.close();
    assert.deepEqual(owner, { tenant_id: "tenant-a", user_id: "alice", old_claim_key: oldKey });
  } finally {
    await nemos?.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("public export remains complete and parseable above the former per-layer cap after restart", async () => {
  const dir = await mkdtemp(join(tmpdir(), "nemos-integration-export-"));
  const path = join(dir, "export.db");
  const llm = emptyExtractionLlm([]);
  let nemos: Nemos | undefined;
  try {
    nemos = new Nemos(sqliteConfig(path, "tenant-a", llm));
    const storage = nemos.raw().storage;
    for (let index = 0; index < 1_005; index += 1) {
      const suffix = index.toString().padStart(4, "0");
      storage.insert("tenant-a", "alice", exportMemory(`export-${suffix}`, `export row ${suffix}`));
    }
    storage.insert("tenant-a", "bob", exportMemory("bob-private", "bob export must not leak"));
    await nemos.close();
    nemos = undefined;

    nemos = new Nemos(sqliteConfig(path, "tenant-b", llm));
    nemos.raw().storage.insert(
      "tenant-b",
      "alice",
      exportMemory("tenant-b-private", "tenant B export must not leak"),
    );
    await nemos.close();
    nemos = undefined;

    nemos = new Nemos(sqliteConfig(path, "tenant-a", llm));
    const user = nemos.forUser("alice");
    const jsonText = await user.export("json-ld");
    const archive = JSON.parse(jsonText) as {
      tenant_id: string;
      user_id: string;
      stores: Record<string, Array<{ id: string; content: string }>>;
    };
    assert.equal(archive.tenant_id, "tenant-a");
    assert.equal(archive.user_id, "alice");
    assert.equal(archive.stores.semantic?.length, 1_005);
    assert.equal(new Set(archive.stores.semantic?.map((item) => item.id)).size, 1_005);
    assert.ok(archive.stores.semantic?.some((item) => item.id === "export-0000"));
    assert.ok(archive.stores.semantic?.some((item) => item.id === "export-1004"));
    assert.ok(!jsonText.includes("bob export must not leak"));
    assert.ok(!jsonText.includes("tenant B export must not leak"));

    const markdown = await user.export("markdown");
    assert.equal((markdown.match(/^---$/gm) ?? []).length, 2 * 1_005);
    assert.match(markdown, /export row 0000/);
    assert.match(markdown, /export row 1004/);
    assert.doesNotMatch(markdown, /export must not leak/);
  } finally {
    await nemos?.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("two- and three-character CJK queries retain topic matches without generic noise", async () => {
  const dir = await mkdtemp(join(tmpdir(), "nemos-integration-short-cjk-"));
  const backends: Array<{
    name: string;
    storage: NemosConfig["storage"];
  }> = [
    { name: "memory", storage: { type: "memory" } },
    { name: "sqlite", storage: { type: "sqlite", path: join(dir, "short-cjk.db") } },
  ];
  try {
    for (const backend of backends) {
      const nemos = new Nemos({
        storage: backend.storage,
        llm: emptyExtractionLlm([]),
        defaultScope: DEFAULT_SCOPE,
        features: { doubleCheck: false, autoLinking: false },
        worker: { manualWorker: true },
      });
      try {
        const user = nemos.forUser(`short-cjk-${backend.name}`);
        const twoChars = await user.write({
          layer: "semantic",
          content: "周末训练项目是羽球",
          source: { authoritative: false, origin: "acceptance", chain_depth: 1 },
        });
        const threeChars = await user.write({
          layer: "semantic",
          content: "校队训练项目是羽毛球",
          source: { authoritative: false, origin: "acceptance", chain_depth: 1 },
        });
        const genericLike = await user.write({
          layer: "semantic",
          content: "我喜欢安静的蓝色房间",
          source: { authoritative: false, origin: "acceptance", chain_depth: 1 },
        });
        const genericQuestion = await user.write({
          layer: "semantic",
          content: "什么安排都可以再讨论",
          source: { authoritative: false, origin: "acceptance", chain_depth: 1 },
        });

        const twoCharResults = await user.search("羽球", { scope: DEFAULT_SCOPE });
        const threeCharResults = await user.search("羽毛球", { scope: DEFAULT_SCOPE });
        assert.ok(twoCharResults.some((memory) => memory.id === twoChars.id), `${backend.name}: two-character topic missing`);
        assert.ok(threeCharResults.some((memory) => memory.id === threeChars.id), `${backend.name}: three-character topic missing`);
        for (const results of [twoCharResults, threeCharResults]) {
          assert.ok(results.every((memory) => memory.id !== genericLike.id), `${backend.name}: generic like noise leaked`);
          assert.ok(results.every((memory) => memory.id !== genericQuestion.id), `${backend.name}: generic question noise leaked`);
        }
      } finally {
        await nemos.close();
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
