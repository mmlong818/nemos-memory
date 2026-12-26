import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  LIFECYCLE_ALGORITHM_VERSION,
  Nemos,
  type LLMConfig,
  type Memory,
} from "../../src/index.js";

const CONTENT = [
  "User: I will take the brown shoes for care this weekend.",
  "User: I have worn the Vans almost every day since last week.",
  "User: Ankle support is important to me.",
  "Assistant: Use a soft brush to clean the boots.",
  "Assistant: When boots are wet, dry them at room temperature and never use direct heat.",
].join("\n");

test("sync and queue apply identical bilingual quality policy on Memory and SQLite", async () => {
  for (const backend of ["memory", "sqlite"] as const) {
    const dir = backend === "sqlite" ? await mkdtemp(join(tmpdir(), "nemos-quality-")) : null;
    const path = dir ? join(dir, "quality.db") : null;
    const nemos = new Nemos({
      storage: backend === "memory" ? { type: "memory" } : { type: "sqlite", path: path! },
      llm: qualityLlm(),
      features: { doubleCheck: false, autoLinking: false },
      worker: { manualWorker: true },
    });
    try {
      const sync = await nemos.forUser("sync").ingest(CONTENT);
      const handle = await nemos.forUser("queue").ingest(CONTENT, { background: true });
      await nemos.runWorkerTick();
      const queued = (await Promise.all([
        nemos.forUser("queue").listByLayer("episodic", { limit: 100 }),
        nemos.forUser("queue").listByLayer("personal_semantic", { limit: 100 }),
        nemos.forUser("queue").listByLayer("procedural", { limit: 100 }),
      ])).flat();

      assert.deepEqual(snapshot(queued), snapshot(sync.derived), `${backend}: sync/queue mismatch`);
      assert.equal(find(sync.derived, "brown shoes")?.layer, "episodic");
      assert.equal(find(sync.derived, "Vans")?.layer, "episodic");
      assert.equal(find(sync.derived, "Ankle support")?.layer, "personal_semantic");
      assert.equal(find(sync.derived, "soft brush")?.layer, "procedural");
      assert.equal(find(sync.derived, "soft brush")?.type, "reference");
      assert.equal(find(sync.derived, "room temperature")?.layer, "procedural");
      assert.equal((await nemos.forUser("queue").getIngestStatus(handle.id))?.status, "completed");

      const recalled = await nemos.forUser("sync").search("brown shoes care this weekend", {
        layers: ["episodic"], topK: 20,
      });
      assert.ok(recalled.some((memory) => memory.content.includes("brown shoes")),
        `${backend}: conservative reclassification must remain recallable`);
      const methodRecall = await nemos.forUser("sync").search("dry wet boots room temperature", {
        layers: ["procedural"], topK: 20,
      });
      assert.ok(methodRecall.some((memory) => memory.content.includes("room temperature")),
        `${backend}: reusable methods must remain recallable`);
    } finally {
      await nemos.close();
      if (dir) await rm(dir, { recursive: true, force: true });
    }
  }
});

test("alpha.22 extraction cache is quality-replayed without another model request", async () => {
  let calls = 0;
  const nemos = new Nemos({
    storage: { type: "memory" },
    llm: {
      provider: "custom",
      name: "quality-cache-replay",
      chat: async () => {
        calls += 1;
        return JSON.stringify({ derived: [] });
      },
    },
    features: { doubleCheck: false, autoLinking: false },
    worker: { manualWorker: true },
  });
  try {
    const user = nemos.forUser("cached-user");
    const handle = await user.ingest("User: I plan to visit the repair shop next week.", {
      background: true,
    });
    const cached = rawMemory("cached-plan", "procedural", "I plan to visit the repair shop next week.");
    const now = "2026-07-01T00:00:00.000Z";
    nemos.raw().storage.upsertLifecycleStage({
      event_id: handle.archival.id,
      stage: "extract",
      algorithm_version: LIFECYCLE_ALGORITHM_VERSION,
      idempotency_key: "quality-alpha22-cache",
      status: "completed",
      generation: 1,
      metadata_json: JSON.stringify({ derived: [cached] }),
      started_at: now,
      updated_at: now,
      completed_at: now,
      last_error: null,
    });

    await nemos.runWorkerTick();
    assert.equal(calls, 0);
    assert.equal((await user.getIngestStatus(handle.id))?.status, "completed");
    const episodic = await user.listByLayer("episodic", { limit: 20 });
    assert.equal(episodic.find((memory) => memory.id === cached.id)?.layer, "episodic");

    const stage = nemos.raw().storage.getLifecycleStage(
      handle.archival.id, "extract", LIFECYCLE_ALGORITHM_VERSION,
    );
    const replayed = JSON.parse(stage?.metadata_json ?? "{}") as { derived?: Memory[] };
    assert.equal(replayed.derived?.find((memory) => memory.id === cached.id)?.layer, "episodic");
  } finally {
    await nemos.close();
  }
});

function qualityLlm(): LLMConfig {
  return {
    provider: "custom",
    name: "quality-integration",
    chat: async () => JSON.stringify({
      archival: {
        arousal: { value: 0, signal_sources: [] },
        surprise: { value: 0, basis: "quality-test" },
      },
      derived: [
        raw("procedural", "I will take the brown shoes for care this weekend."),
        raw("personal_semantic", "I have worn the Vans almost every day since last week."),
        raw("personal_semantic", "Ankle support is important to me."),
        raw("personal_semantic", "Use a soft brush to clean the boots."),
        raw("procedural", "When boots are wet, dry them at room temperature and never use direct heat."),
      ],
    }),
  };
}

function raw(layer: string, content: string): Record<string, unknown> {
  return {
    layer,
    content,
    type: layer === "personal_semantic" ? "user" : "project",
    source: { authoritative: false, origin: "quality-integration", chain_depth: 1 },
    arousal: { value: 0, signal_sources: [] },
    surprise: { value: 0, basis: "quality-test" },
  };
}

function rawMemory(id: string, layer: Memory["layer"], content: string): Memory {
  return {
    id,
    layer,
    type: "project",
    content,
    scope: "global",
    source: { authoritative: false, kind: "derived", origin: "alpha22-cache", chain_depth: 1 },
    arousal: { value: 0, signal_sources: [] },
    surprise: { value: 0, basis: "alpha22-cache" },
    ownership: { kind: "self", consent_status: "implicit" },
    created_at: "2026-07-01T00:00:00.000Z",
    last_accessed: "2026-07-01T00:00:00.000Z",
    access_count: 0,
    stability: 1,
    schema_version: "0.7.5",
    generation: 1,
  };
}

function find(memories: Memory[], needle: string): Memory | undefined {
  return memories.find((memory) => memory.content.includes(needle));
}

function snapshot(memories: Memory[]): Array<{ layer: string; content: string }> {
  return memories.map(({ layer, content }) => ({ layer, content }))
    .sort((left, right) => left.content.localeCompare(right.content));
}
