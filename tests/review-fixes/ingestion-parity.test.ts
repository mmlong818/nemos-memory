import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  LIFECYCLE_ALGORITHM_VERSION,
  Nemos,
  type LLMConfig,
  type Memory,
  type Storage,
} from "../../src/index.js";

type Backend = { name: string; storage: { type: "memory" } | { type: "sqlite"; path: string } };

function extractionLlm(calls: string[], mode: "empty" | "structured"): LLMConfig {
  return {
    provider: "custom",
    name: `review-${mode}`,
    chat: async (_system, user) => {
      calls.push(user);
      return JSON.stringify({
        archival: {
          arousal: { value: 0, signal_sources: [] },
          surprise: { value: 0, basis: "test" },
        },
        derived: mode === "empty" ? [] : [
          {
            layer: "semantic",
            content: "项目状态已确认",
            type: "project",
            source: { authoritative: false, origin: "review-structured", chain_depth: 1 },
            trust_tier: 2,
            arousal: { value: 0.2, signal_sources: ["test"] },
            surprise: { value: 0.1, basis: "test" },
          },
        ],
      });
    },
  };
}

async function withBackends(run: (backend: Backend) => Promise<void>): Promise<void> {
  await run({ name: "memory", storage: { type: "memory" } });
  const dir = await mkdtemp(join(tmpdir(), "nemos-review-ingestion-"));
  try {
    await run({ name: "sqlite", storage: { type: "sqlite", path: join(dir, "memory.db") } });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("sync and background ingestion derive the same controlled assertion on both backends", async () => {
  await withBackends(async (backend) => {
    const calls: string[] = [];
    const nemos = new Nemos({
      storage: backend.storage,
      llm: extractionLlm(calls, "empty"),
      features: { doubleCheck: false, autoLinking: false },
      worker: { manualWorker: true },
    });
    try {
      const contentDate = "2026-07-10T09:00:00+08:00";
      const visibility = {
        owner: { kind: "agent" as const, id: "review-writer" },
        sharedWith: [{ kind: "team" as const, id: "review-team" }],
      };
      const scenario = { name: "review-sensitive", privacy: { sensitive: true } };
      const sync = await nemos.forUser("sync-user").ingest("我最喜欢的颜色是绿色。", {
        contentDate, visibility, scenario,
      });
      const handle = await nemos.forUser("background-user").ingest("我最喜欢的颜色是绿色。", {
        background: true, contentDate, visibility, scenario,
      });
      await nemos.runWorkerTick();
      const background = await nemos.forUser("background-user").listByLayer("personal_semantic");

      const syncColor = sync.derived.find((memory) => memory.predicate === "preference.color");
      const backgroundColor = background.find((memory) => memory.predicate === "preference.color");
      assert.ok(syncColor, `${backend.name}: sync controlled assertion missing`);
      assert.ok(backgroundColor, `${backend.name}: background controlled assertion missing`);
      assert.equal(backgroundColor.object_json, syncColor.object_json);
      assert.equal(backgroundColor.event_at, contentDate);
      assert.equal(backgroundColor.valid_at, syncColor.valid_at);
      assert.equal(backgroundColor.source.origin, "deterministic-controlled-claim");
      assert.deepEqual(syncColor.visibility, sync.archival.visibility);
      assert.deepEqual(backgroundColor.visibility, handle.archival.visibility);
      assert.equal(syncColor.sensitive, true);
      assert.equal(backgroundColor.sensitive, true);
      assert.equal((await nemos.forUser("background-user").getIngestStatus(handle.id))?.status, "completed");
    } finally {
      await nemos.close();
    }
  });
});

test("sync and background ingestion preserve contentDate and enrichment semantics on both backends", async () => {
  await withBackends(async (backend) => {
    const nemos = new Nemos({
      storage: backend.storage,
      llm: extractionLlm([], "structured"),
      features: { doubleCheck: false, autoLinking: false },
      worker: { manualWorker: true },
    });
    try {
      const contentDate = "2026-07-10T09:00:00+08:00";
      const scenario = {
        name: "review-literal",
        utteranceMode: "literal" as const,
        privacy: { sensitive: true },
      };
      const sync = await nemos.forUser("sync-time").ingest("项目状态已确认", { contentDate, scenario });
      await nemos.forUser("background-time").ingest("项目状态已确认", { background: true, contentDate, scenario });
      await nemos.runWorkerTick();
      const background = await nemos.forUser("background-time").listByLayer("semantic");
      const syncMemory = sync.derived.find((memory) => memory.content === "项目状态已确认");
      const backgroundMemory = background.find((memory) => memory.content === "项目状态已确认");

      assert.ok(syncMemory, `${backend.name}: sync structured memory missing`);
      assert.ok(backgroundMemory, `${backend.name}: background structured memory missing`);
      for (const memory of [syncMemory, backgroundMemory]) {
        assert.equal(memory.event_at, contentDate);
        assert.equal(memory.scenario, "review-literal");
        assert.equal(memory.utterance_mode, "literal");
        assert.equal(memory.sensitive, true);
        assert.equal(memory.trust_tier, 2);
        assert.equal(memory.source.origin, "review-structured");
      }
    } finally {
      await nemos.close();
    }
  });
});

test("background retry reuses the fully enriched extraction cache on both backends", async () => {
  await withBackends(async (backend) => {
    const calls: string[] = [];
    const nemos = new Nemos({
      storage: backend.storage,
      llm: extractionLlm(calls, "structured"),
      features: { doubleCheck: false, autoLinking: false },
      worker: { manualWorker: true, maxAttempts: 2 },
    });
    const storage = nemos.raw().storage;
    const originalInsert = storage.insert.bind(storage);
    let rejectFirstDerivedInsert = true;
    storage.insert = ((tenantId: string, userId: string, memory: Memory) => {
      if (rejectFirstDerivedInsert && memory.layer !== "archival") {
        rejectFirstDerivedInsert = false;
        throw new Error("review injected persist failure");
      }
      originalInsert(tenantId, userId, memory);
    }) as Storage["insert"];

    try {
      const contentDate = "2026-07-10T09:00:00+08:00";
      const user = nemos.forUser("retry-user");
      const visibility = { owner: { kind: "agent" as const, id: "retry-writer" } };
      const scenario = { name: "retry-sensitive", privacy: { sensitive: true } };
      const handle = await user.ingest("我最喜欢的颜色是绿色。", {
        background: true, contentDate, visibility, scenario,
      });

      await nemos.runWorkerTick();
      assert.equal((await user.getIngestStatus(handle.id))?.status, "queued");
      assert.equal(calls.length, 1, `${backend.name}: first attempt should analyze once`);

      storage.updateQueueStatus(handle.id, { next_attempt_at: "2000-01-01T00:00:00.000Z" });
      await nemos.runWorkerTick();

      assert.equal(calls.length, 1, `${backend.name}: retry must use extraction cache`);
      assert.equal((await user.getIngestStatus(handle.id))?.status, "completed");
      const colors = await user.listByLayer("personal_semantic");
      const color = colors.find((memory) => memory.predicate === "preference.color");
      assert.ok(color, `${backend.name}: cached extraction must include controlled assertion enrichment`);
      assert.equal(color.event_at, contentDate);
      assert.deepEqual(color.visibility, handle.archival.visibility);
      assert.equal(color.sensitive, true);
    } finally {
      await nemos.close();
    }
  });
});

test("legacy cached extraction is enriched once without rerunning the LLM on both backends", async () => {
  await withBackends(async (backend) => {
    const calls: string[] = [];
    const nemos = new Nemos({
      storage: backend.storage,
      llm: extractionLlm(calls, "structured"),
      features: { doubleCheck: false, autoLinking: false },
      worker: { manualWorker: true, maxAttempts: 2 },
    });
    const storage = nemos.raw().storage;
    const originalInsert = storage.insert.bind(storage);
    let rejectFirstDerivedInsert = true;
    storage.insert = ((tenantId: string, userId: string, memory: Memory) => {
      if (rejectFirstDerivedInsert && memory.layer !== "archival") {
        rejectFirstDerivedInsert = false;
        throw new Error("review injected legacy-cache persist failure");
      }
      originalInsert(tenantId, userId, memory);
    }) as Storage["insert"];

    try {
      const contentDate = "2026-07-10T09:00:00+08:00";
      const user = nemos.forUser("legacy-cache-user");
      const visibility = { owner: { kind: "agent" as const, id: "legacy-cache-writer" } };
      const scenario = { name: "legacy-cache-sensitive", privacy: { sensitive: true } };
      const handle = await user.ingest("我最喜欢的颜色是绿色。", {
        background: true, contentDate, visibility, scenario,
      });
      const now = new Date().toISOString();
      const legacy: Memory = {
        id: "sem_legacy_cached",
        layer: "semantic",
        type: "project",
        scope: "global",
        content: "legacy cached fact",
        source: { authoritative: false, kind: "derived", origin: "legacy-cache", chain_depth: 1 },
        arousal: { value: 0, signal_sources: [] },
        surprise: { value: 0, basis: "legacy" },
        ownership: { kind: "self", consent_status: "implicit" },
        created_at: now,
        last_accessed: now,
        access_count: 0,
        stability: 1,
        schema_version: "0.7.5",
        generation: 1,
        visibility: { owner: { kind: "global" } },
      };
      storage.upsertLifecycleStage({
        event_id: handle.archival.id,
        stage: "extract",
        algorithm_version: LIFECYCLE_ALGORITHM_VERSION,
        idempotency_key: `legacy-${handle.id}`,
        status: "completed",
        generation: 1,
        metadata_json: JSON.stringify({ derived: [legacy] }),
        started_at: now,
        updated_at: now,
        completed_at: now,
        last_error: null,
      });

      await nemos.runWorkerTick();
      assert.equal((await user.getIngestStatus(handle.id))?.status, "queued");
      assert.equal(calls.length, 0, `${backend.name}: cached retry must not call the LLM`);
      const firstCache = readCachedExtraction(storage, handle.archival.id);
      const firstIds = firstCache.map((memory) => memory.id);
      assert.ok(firstCache.some((memory) => memory.id === legacy.id && memory.event_at === contentDate));
      assert.equal(firstCache.filter((memory) => memory.predicate === "preference.color").length, 1);
      assert.ok(firstCache.every((memory) =>
        JSON.stringify(memory.visibility) === JSON.stringify(handle.archival.visibility)));
      assert.notDeepEqual(legacy.visibility, handle.archival.visibility);
      assert.equal(firstCache.find((memory) => memory.predicate === "preference.color")?.sensitive, true);

      storage.updateQueueStatus(handle.id, { next_attempt_at: "2000-01-01T00:00:00.000Z" });
      await nemos.runWorkerTick();

      const secondCache = readCachedExtraction(storage, handle.archival.id);
      assert.deepEqual(secondCache.map((memory) => memory.id), firstIds);
      assert.equal(secondCache.filter((memory) => memory.predicate === "preference.color").length, 1);
      assert.equal(calls.length, 0, `${backend.name}: second cached retry must not call the LLM`);
      assert.equal((await user.getIngestStatus(handle.id))?.status, "completed");
      assert.equal((await user.listByLayer("personal_semantic")).filter(
        (memory) => memory.predicate === "preference.color",
      ).length, 1);
    } finally {
      await nemos.close();
    }
  });
});

function readCachedExtraction(storage: Storage, eventId: string): Memory[] {
  const stage = storage.getLifecycleStage(eventId, "extract", LIFECYCLE_ALGORITHM_VERSION);
  assert.ok(stage?.metadata_json, "extract cache should exist");
  const parsed = JSON.parse(stage.metadata_json) as { derived?: Memory[] };
  assert.ok(Array.isArray(parsed.derived));
  return parsed.derived;
}
