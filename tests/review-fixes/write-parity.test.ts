import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  Nemos,
  type EmbeddingConfig,
  type LLMConfig,
  type Memory,
  type MemoryPacket,
} from "../../src/index.js";

const RAW_EVENT = [
  "Atlas release record.",
  "The target date is 2026-08-15.",
  "The checklist requires a change freeze, verification, and deployment.",
  "The review meeting approved that checklist.",
].join(" ");

const FACTS = [
  {
    layer: "semantic",
    content: "Project Atlas release target is 2026-08-15.",
    type: "project",
    origin: "parity-fact-extractor",
  },
  {
    layer: "procedural",
    content: "Atlas release procedure: freeze changes, run verification, then deploy.",
    type: "workflow",
    origin: "parity-procedure-extractor",
  },
  {
    layer: "episodic",
    content: "Atlas review meeting approved the release checklist.",
    type: "meeting",
    origin: "parity-event-extractor",
  },
] as const;

const QUERY = "Atlas release target procedure and review meeting evidence";
const EXPECTED_STAGES = [
  ["append", "completed", 0],
  ["extract", "completed", 1],
  ["persist", "completed", 1],
  ["link", "completed", 1],
  ["schedule", "completed", 1],
  ["complete", "completed", 1],
] as const;

type Backend = "memory" | "sqlite";
type EmbeddingCall = { kind: "single" | "batch"; texts: string[] };

for (const backend of ["memory", "sqlite"] as const) {
  test(`${backend}: single and batch embedding writes preserve facts, provenance, lifecycle, recall order, and evidence`, async () => {
    const dir = backend === "sqlite" ? await mkdtemp(join(tmpdir(), "nemos-write-parity-")) : null;
    const singleCalls: EmbeddingCall[] = [];
    const batchCalls: EmbeddingCall[] = [];
    const singleLlmCalls: Array<{ system: string; user: string }> = [];
    const batchLlmCalls: Array<{ system: string; user: string }> = [];
    const single = makeNemos(backend, dir && join(dir, "single.db"), "single", singleCalls, singleLlmCalls);
    const batch = makeNemos(backend, dir && join(dir, "batch.db"), "batch", batchCalls, batchLlmCalls);

    try {
      const singleUser = single.forUser("parity-user");
      const batchUser = batch.forUser("parity-user");
      const [singleResult, batchResult] = await Promise.all([
        singleUser.ingest(RAW_EVENT, { contentDate: "2026-08-01T09:30:00.000Z" }),
        batchUser.ingest(RAW_EVENT, { contentDate: "2026-08-01T09:30:00.000Z" }),
      ]);

      assert.deepEqual(singleLlmCalls, batchLlmCalls, `${backend}: extraction prompts diverged`);
      assert.equal(singleLlmCalls.length, 1, `${backend}: deterministic extraction should run exactly once per route`);
      assert.deepEqual(flattenCalls(singleCalls), flattenCalls(batchCalls), `${backend}: vector inputs diverged`);
      assert.deepEqual(
        batchCalls.filter((call) => call.kind === "batch").map((call) => call.texts),
        [FACTS.map((fact) => fact.content)],
        `${backend}: derived writes did not use one positional batch`,
      );
      assert.equal(singleCalls.some((call) => call.kind === "batch"), false);

      const singleMemories = single.raw().storage.listAll("default", "parity-user");
      const batchMemories = batch.raw().storage.listAll("default", "parity-user");
      assert.deepEqual(
        snapshotMemories(singleMemories, singleResult.archival.id),
        snapshotMemories(batchMemories, batchResult.archival.id),
        `${backend}: persisted semantic state diverged`,
      );
      assertPersistedContract(singleMemories, singleResult.archival.id, backend);
      assertPersistedContract(batchMemories, batchResult.archival.id, backend);

      const singleStages = stageSnapshot(single.raw().storage.listLifecycleStages(singleResult.archival.id));
      const batchStages = stageSnapshot(batch.raw().storage.listLifecycleStages(batchResult.archival.id));
      assert.deepEqual(singleStages, EXPECTED_STAGES, `${backend}: single lifecycle is incomplete`);
      assert.deepEqual(batchStages, EXPECTED_STAGES, `${backend}: batch lifecycle is incomplete`);
      assert.deepEqual(singleStages, batchStages, `${backend}: lifecycle status diverged`);

      const [singleRecall, batchRecall] = await Promise.all([
        singleUser.recall(QUERY, { includeEvidence: true, maxResults: 10, minScore: 0 }),
        batchUser.recall(QUERY, { includeEvidence: true, maxResults: 10, minScore: 0 }),
      ]);
      const singleRecallSnapshot = snapshotRecall(singleRecall, singleMemories, singleResult.archival.id);
      const batchRecallSnapshot = snapshotRecall(batchRecall, batchMemories, batchResult.archival.id);
      assert.deepEqual(singleRecallSnapshot, batchRecallSnapshot, `${backend}: recall ranking or evidence diverged`);
      assertRecallContract(singleRecallSnapshot, backend);
      assert.deepEqual(flattenCalls(singleCalls), flattenCalls(batchCalls), `${backend}: recall vector inputs diverged`);
    } finally {
      await Promise.all([single.close(), batch.close()]);
      if (dir) await rm(dir, { recursive: true, force: true });
    }
  });
}

function makeNemos(
  backend: Backend,
  sqlitePath: string | null,
  mode: "single" | "batch",
  embeddingCalls: EmbeddingCall[],
  llmCalls: Array<{ system: string; user: string }>,
): Nemos {
  const embedding: EmbeddingConfig = {
    provider: "custom",
    modelId: "write-parity-v1",
    dim: 4,
    embed: async (text) => {
      embeddingCalls.push({ kind: "single", texts: [text] });
      return vectorFor(text);
    },
    ...(mode === "batch" ? {
      embedBatch: async (texts: string[]) => {
        embeddingCalls.push({ kind: "batch", texts: [...texts] });
        return texts.map(vectorFor);
      },
    } : {}),
  };
  return new Nemos({
    storage: backend === "memory"
      ? { type: "memory" }
      : { type: "sqlite", path: sqlitePath! },
    llm: extractionLlm(llmCalls),
    embedding,
    features: { doubleCheck: false, autoLinking: false, reflect: { enabled: false } },
    worker: { manualWorker: true },
  });
}

function extractionLlm(calls: Array<{ system: string; user: string }>): LLMConfig {
  return {
    provider: "custom",
    name: "write-parity-extractor",
    chat: async (system, user) => {
      calls.push({ system, user });
      return JSON.stringify({
        archival: {
          arousal: { value: 0.1, signal_sources: ["explicit-record"] },
          surprise: { value: 0.1, basis: "routine-release-record" },
        },
        derived: FACTS.map((fact) => ({
          layer: fact.layer,
          content: fact.content,
          type: fact.type,
          source: {
            authoritative: false,
            origin: fact.origin,
            chain_depth: 1,
            extractor: "write-parity-extractor-v1",
            confidence: "high",
          },
          trust_tier: 2,
          arousal: { value: 1, signal_sources: ["explicit-test-signal"] },
          surprise: { value: 1, basis: "explicit-test-signal" },
        })),
      });
    },
  };
}

function vectorFor(text: string): Float32Array {
  if (text === QUERY || text === FACTS[0].content) return new Float32Array([1, 0, 0, 0]);
  if (text === FACTS[1].content) return new Float32Array([0.8, 0.6, 0, 0]);
  if (text === FACTS[2].content) return new Float32Array([0.6, 0.8, 0, 0]);
  if (text === RAW_EVENT) return new Float32Array([0.2, 0.2, 0.2, 0.94]);
  throw new Error(`unexpected embedding input: ${text}`);
}

function flattenCalls(calls: EmbeddingCall[]): string[] {
  return calls.flatMap((call) => call.texts);
}

function snapshotMemories(memories: Memory[], eventId: string): unknown[] {
  const names = new Map(memories.map((memory) => [memory.id, memoryName(memory)]));
  names.set(eventId, "event");
  const name = (id: string): string => names.get(id) ?? `unknown:${id}`;
  return [...memories]
    .sort((a, b) => memoryName(a).localeCompare(memoryName(b)))
    .map((memory) => ({
      name: memoryName(memory),
      layer: memory.layer,
      type: memory.type,
      scope: memory.scope,
      content: memory.content,
      source: memory.source,
      arousal: memory.arousal,
      surprise: memory.surprise,
      ownership: memory.ownership,
      generation: memory.generation,
      archival_ref: memory.archival_ref ? name(memory.archival_ref) : null,
      source_event_ids: (memory.source_event_ids ?? []).map(name).sort(),
      related: (memory.related ?? []).map(name).sort(),
      corrects: (memory.corrects ?? []).map(name).sort(),
      corrected_by: (memory.corrected_by ?? []).map(name).sort(),
      supersedes: memory.supersedes ? name(memory.supersedes) : null,
      belief_state: memory.belief_state ?? "active",
      evidence_coverage: memory.evidence_coverage,
      evidence_count: memory.evidence_count,
      promotion_state: memory.promotion_state,
      promotion_reason: memory.promotion_reason,
      salience: memory.salience && {
        score: memory.salience.score,
        signals: memory.salience.signals,
        algorithm_version: memory.salience.algorithm_version,
      },
      embedding_model_id: memory.embedding_model_id,
      event_at: memory.event_at,
      trust_tier: memory.trust_tier,
    }));
}

function assertPersistedContract(memories: Memory[], eventId: string, backend: Backend): void {
  assert.equal(memories.length, FACTS.length + 1, `${backend}: unexpected persisted memory count`);
  const archival = memories.find((memory) => memory.id === eventId);
  assert.ok(archival, `${backend}: archival source event missing`);
  assert.equal(archival.layer, "archival");
  assert.equal(archival.source.authoritative, true);
  assert.equal(archival.evidence_coverage, "direct");
  assert.equal(archival.evidence_count, 1);

  for (const fact of FACTS) {
    const memory = memories.find((candidate) => candidate.content === fact.content);
    assert.ok(memory, `${backend}: missing ${fact.layer} fact`);
    assert.equal(memory.layer, fact.layer);
    assert.equal(memory.source.authoritative, false);
    assert.equal(memory.source.kind, "derived");
    assert.equal(memory.source.origin, fact.origin);
    assert.equal(memory.source.extractor, "write-parity-extractor-v1");
    assert.equal(memory.source.confidence, "high");
    assert.equal(memory.archival_ref, eventId);
    assert.deepEqual(memory.source_event_ids, [eventId]);
    assert.equal(memory.belief_state ?? "active", "active");
    assert.equal(memory.evidence_coverage, "supported");
    assert.equal(memory.evidence_count, 1);
  }
}

function stageSnapshot(stages: ReturnType<Nemos["raw"]>["storage"] extends infer _Storage
  ? Array<{ stage: string; status: string; generation: number }>
  : never): Array<[string, string, number]> {
  const order = new Map(EXPECTED_STAGES.map((stage, index) => [stage[0], index]));
  return stages
    .map((stage) => [stage.stage, stage.status, stage.generation] as [string, string, number])
    .sort((a, b) => (order.get(a[0]) ?? 99) - (order.get(b[0]) ?? 99));
}

function snapshotRecall(packet: MemoryPacket, memories: Memory[], eventId: string): unknown {
  const names = new Map(memories.map((memory) => [memory.id, memoryName(memory)]));
  names.set(eventId, "event");
  return {
    reliable: packet.reliable,
    items: packet.items.map((item) => ({
      name: names.get(item.memory.id) ?? `unknown:${item.memory.id}`,
      layer: item.memory.layer,
      content: item.memory.content,
      archival_ref: item.memory.archival_ref ? names.get(item.memory.archival_ref) : null,
      source_event_ids: (item.memory.source_event_ids ?? []).map((id) => names.get(id) ?? `unknown:${id}`).sort(),
      belief_state: item.memory.belief_state ?? "active",
      evidence_coverage: item.memory.evidence_coverage,
      evidence_count: item.memory.evidence_count,
      reasons: item.reasons.map((reason) => ({ channel: reason.channel, rank: reason.rank })),
    })),
  };
}

function assertRecallContract(
  snapshot: ReturnType<typeof snapshotRecall>,
  backend: Backend,
): void {
  const typed = snapshot as {
    reliable: boolean;
    items: Array<{
      name: string;
      layer: string;
      content: string;
      archival_ref: string | null | undefined;
      source_event_ids: string[];
      belief_state?: string;
      evidence_coverage?: string;
      evidence_count?: number;
      reasons: Array<{ channel: string; rank: number }>;
    }>;
  };
  assert.equal(typed.reliable, true, `${backend}: recall should be reliable`);
  assert.equal(typed.items[0]?.content, FACTS[0].content, `${backend}: deterministic top result changed`);
  for (const fact of FACTS) {
    const item = typed.items.find((candidate) => candidate.content === fact.content);
    assert.ok(item, `${backend}: recall omitted ${fact.layer} fact`);
    assert.equal(item.archival_ref, "event");
    assert.deepEqual(item.source_event_ids, ["event"]);
    assert.equal(item.belief_state, "active");
    assert.equal(item.evidence_coverage, "supported");
    assert.equal(item.evidence_count, 1);
  }
  const evidence = typed.items.find((item) => item.name === "event");
  assert.ok(evidence, `${backend}: recall omitted immutable source evidence`);
  assert.equal(evidence.layer, "archival");
  assert.ok(evidence.reasons.some((reason) => reason.channel === "evidence"));
}

function memoryName(memory: Memory): string {
  return memory.layer === "archival" ? "event" : `${memory.layer}:${memory.content}`;
}
