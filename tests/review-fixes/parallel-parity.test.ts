import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  Nemos,
  type EmbeddingConfig,
  type LifecycleStageRecord,
  type LLMConfig,
  type Memory,
  type MemoryPacket,
} from "../../src/index.js";

const BLOCKS = [
  "## BLOCK_A\nAlpha source marker A has deterministic padding 1111111111.",
  "## BLOCK_B\nBeta source marker B has deterministic padding 2222222222.",
  "## BLOCK_C\nGamma source marker C has deterministic padding 3333333333.",
  "## BLOCK_D\nDelta source marker D has deterministic padding 4444444444.",
] as const;
const CONTENT = BLOCKS.join("\n");
const QUERY = "all BLOCK_A BLOCK_B BLOCK_C BLOCK_D source evidence";
const FACTS = [
  "Atlas shared release rule is stable.",
  "Atlas Alpha fact comes from block A.",
  "Atlas Beta fact comes from block B.",
  "Atlas Gamma procedure comes from block C.",
  "Atlas Delta review happened in block D.",
] as const;

type Backend = "memory" | "sqlite";
type Route = "serial" | "parallel";

interface LlmObservation {
  prompts: Array<{ system: string; user: string }>;
  completions: string[];
  active: number;
  maxActive: number;
}

interface EmbeddingObservation {
  calls: Array<{ kind: "single" | "batch"; texts: string[] }>;
}

for (const backend of ["memory", "sqlite"] as const) {
  test(`${backend}: bounded parallel chunk extraction is semantically identical to serial extraction`, async () => {
    const dir = backend === "sqlite" ? await mkdtemp(join(tmpdir(), "nemos-parallel-parity-")) : null;
    const serialLlm = observation();
    const parallelLlm = observation();
    const serialEmbedding: EmbeddingObservation = { calls: [] };
    const parallelEmbedding: EmbeddingObservation = { calls: [] };
    const serial = makeNemos(backend, dir && join(dir, "serial.db"), "serial", serialLlm, serialEmbedding);
    const parallel = makeNemos(backend, dir && join(dir, "parallel.db"), "parallel", parallelLlm, parallelEmbedding);

    try {
      const serialUser = serial.forUser("parity-user");
      const parallelUser = parallel.forUser("parity-user");
      const serialResult = await serialUser.ingest(CONTENT, ingestOptions());
      const parallelResult = await parallelUser.ingest(CONTENT, ingestOptions());

      assert.equal(serialLlm.prompts.length, BLOCKS.length, `${backend}: serial route did not produce four chunks`);
      assert.deepEqual(parallelLlm.prompts, serialLlm.prompts, `${backend}: parallel route changed prompts or prompt order`);
      assert.equal(serialLlm.maxActive, 1, `${backend}: extractionConcurrency=1 was not serial`);
      assert.equal(parallelLlm.maxActive, 3, `${backend}: extractionConcurrency=3 did not create real overlap`);
      assert.deepEqual(serialLlm.completions, ["A", "B", "C", "D"]);
      assert.deepEqual(parallelLlm.completions, ["B", "D", "C", "A"], `${backend}: chunks did not finish out of order`);

      assert.deepEqual(serialResult.derived.map((memory) => memory.content), FACTS);
      assert.deepEqual(parallelResult.derived.map((memory) => memory.content), FACTS);
      assert.equal(serialResult.derived.filter((memory) => memory.content === FACTS[0]).length, 1);
      assert.equal(parallelResult.derived.filter((memory) => memory.content === FACTS[0]).length, 1);
      assert.equal(serialResult.derived[0]?.source.origin, "chunk-a-shared");
      assert.equal(parallelResult.derived[0]?.source.origin, "chunk-a-shared");

      assert.deepEqual(
        snapshotDerived(serialResult.derived, serialResult.archival.id),
        snapshotDerived(parallelResult.derived, parallelResult.archival.id),
        `${backend}: fact order, state, source, or evidence diverged`,
      );
      assert.deepEqual(flattenEmbeddingInputs(serialEmbedding), flattenEmbeddingInputs(parallelEmbedding));
      assert.deepEqual(
        flattenEmbeddingInputs(serialEmbedding),
        [CONTENT, ...FACTS],
        `${backend}: write embedding inputs did not preserve merged fact order`,
      );

      const serialStages = stageSnapshot(serial.raw().storage.listLifecycleStages(serialResult.archival.id));
      const parallelStages = stageSnapshot(parallel.raw().storage.listLifecycleStages(parallelResult.archival.id));
      assert.deepEqual(parallelStages, serialStages, `${backend}: lifecycle status diverged`);
      assert.deepEqual(serialStages, [
        ["append", "completed", 0],
        ["extract", "completed", 1],
        ["persist", "completed", 1],
        ["link", "completed", 1],
        ["schedule", "completed", 1],
        ["complete", "completed", 1],
      ]);

      const [serialRecall, parallelRecall] = await Promise.all([
        serialUser.recall(QUERY, { includeEvidence: true, maxResults: 12, minScore: 0 }),
        parallelUser.recall(QUERY, { includeEvidence: true, maxResults: 12, minScore: 0 }),
      ]);
      const serialRecallSnapshot = snapshotRecall(serialRecall, serialResult.archival.id);
      const parallelRecallSnapshot = snapshotRecall(parallelRecall, parallelResult.archival.id);
      assert.deepEqual(parallelRecallSnapshot, serialRecallSnapshot, `${backend}: recall rank or evidence diverged`);
      assertRecallContract(serialRecall, serialResult.archival.id, backend);
      assert.deepEqual(flattenEmbeddingInputs(serialEmbedding), flattenEmbeddingInputs(parallelEmbedding));
    } finally {
      await Promise.all([serial.close(), parallel.close()]);
      if (dir) await rm(dir, { recursive: true, force: true });
    }
  });
}

function makeNemos(
  backend: Backend,
  sqlitePath: string | null,
  route: Route,
  llmObservation: LlmObservation,
  embeddingObservation: EmbeddingObservation,
): Nemos {
  return new Nemos({
    storage: backend === "memory" ? { type: "memory" } : { type: "sqlite", path: sqlitePath! },
    llm: fixedLlm(llmObservation),
    embedding: fixedEmbedding(embeddingObservation),
    features: {
      doubleCheck: false,
      autoLinking: false,
      extractionConcurrency: route === "serial" ? 1 : 3,
      reflect: { enabled: false },
    },
    worker: { manualWorker: true },
  });
}

function ingestOptions() {
  return {
    contentDate: "2026-08-02T10:00:00.000Z",
    scenario: {
      name: "parallel-parity",
      utteranceMode: "literal" as const,
      chunking: { maxChars: 78, overlap: 0 },
    },
  };
}

function observation(): LlmObservation {
  return { prompts: [], completions: [], active: 0, maxActive: 0 };
}

function fixedLlm(observed: LlmObservation): LLMConfig {
  return {
    provider: "custom",
    name: "parallel-parity-extractor",
    chat: async (system, user) => {
      const marker = blockMarker(user);
      observed.prompts.push({ system, user });
      observed.active += 1;
      observed.maxActive = Math.max(observed.maxActive, observed.active);
      try {
        await delay({ A: 90, B: 10, C: 50, D: 5 }[marker]);
        observed.completions.push(marker);
        return JSON.stringify({
          archival: {
            arousal: { value: 0, signal_sources: [] },
            surprise: { value: 0, basis: "deterministic-test" },
          },
          derived: derivedFor(marker),
        });
      } finally {
        observed.active -= 1;
      }
    },
  };
}

function derivedFor(marker: "A" | "B" | "C" | "D") {
  const common = (layer: "semantic" | "procedural" | "episodic", content: string, origin: string) => ({
    layer,
    content,
    type: layer === "procedural" ? "workflow" : layer === "episodic" ? "meeting" : "project",
    source: {
      authoritative: false,
      origin,
      chain_depth: 1,
      extractor: "parallel-parity-v1",
      confidence: "high",
    },
    trust_tier: 2,
    arousal: { value: 1, signal_sources: ["deterministic-test"] },
    surprise: { value: 1, basis: "deterministic-test" },
  });
  if (marker === "A") return [
    common("semantic", FACTS[0], "chunk-a-shared"),
    common("semantic", FACTS[1], "chunk-a"),
  ];
  if (marker === "B") return [
    common("semantic", FACTS[0].toUpperCase(), "chunk-b-duplicate"),
    common("semantic", FACTS[2], "chunk-b"),
  ];
  if (marker === "C") return [common("procedural", FACTS[3], "chunk-c")];
  return [common("episodic", FACTS[4], "chunk-d")];
}

function blockMarker(user: string): "A" | "B" | "C" | "D" {
  for (const marker of ["A", "B", "C", "D"] as const) {
    if (user.includes(`BLOCK_${marker}`)) return marker;
  }
  throw new Error(`missing block marker in prompt: ${user}`);
}

function fixedEmbedding(observed: EmbeddingObservation): EmbeddingConfig {
  return {
    provider: "custom",
    modelId: "parallel-parity-embedding-v1",
    dim: 4,
    embed: async (text) => {
      observed.calls.push({ kind: "single", texts: [text] });
      return vectorFor(text);
    },
    embedBatch: async (texts) => {
      observed.calls.push({ kind: "batch", texts: [...texts] });
      return texts.map(vectorFor);
    },
  };
}

function vectorFor(text: string): Float32Array {
  if (text === QUERY || text === FACTS[0]) return new Float32Array([1, 0, 0, 0]);
  if (text === FACTS[1]) return new Float32Array([0.95, 0.31, 0, 0]);
  if (text === FACTS[2]) return new Float32Array([0.8, 0.6, 0, 0]);
  if (text === FACTS[3]) return new Float32Array([0.6, 0.8, 0, 0]);
  if (text === FACTS[4]) return new Float32Array([0.3, 0.954, 0, 0]);
  if (text === CONTENT) return new Float32Array([0, 0, 0, 1]);
  throw new Error(`unexpected embedding input: ${text}`);
}

function snapshotDerived(memories: Memory[], eventId: string): unknown[] {
  const names = new Map(memories.map((memory) => [memory.id, `${memory.layer}:${memory.content}`]));
  names.set(eventId, "event");
  const name = (id: string) => names.get(id) ?? `unknown:${id}`;
  return memories.map((memory) => ({
    content: memory.content,
    layer: memory.layer,
    type: memory.type,
    scope: memory.scope,
    source: memory.source,
    generation: memory.generation,
    archival_ref: memory.archival_ref ? name(memory.archival_ref) : null,
    source_event_ids: (memory.source_event_ids ?? []).map(name),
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
  }));
}

function stageSnapshot(stages: LifecycleStageRecord[]): Array<[string, string, number]> {
  const order = new Map(["append", "extract", "persist", "link", "schedule", "complete"].map(
    (stage, index) => [stage, index],
  ));
  return stages
    .map((stage) => [stage.stage, stage.status, stage.generation] as [string, string, number])
    .sort((a, b) => (order.get(a[0]) ?? 99) - (order.get(b[0]) ?? 99));
}

function snapshotRecall(packet: MemoryPacket, eventId: string): unknown {
  return {
    reliable: packet.reliable,
    items: packet.items.map((item) => ({
      key: item.memory.id === eventId ? "event" : `${item.memory.layer}:${item.memory.content}`,
      content: item.memory.content,
      layer: item.memory.layer,
      source: item.memory.source,
      archival_ref: item.memory.archival_ref === eventId ? "event" : item.memory.archival_ref ?? null,
      source_event_ids: (item.memory.source_event_ids ?? []).map((id) => id === eventId ? "event" : id),
      belief_state: item.memory.belief_state ?? "active",
      evidence_coverage: item.memory.evidence_coverage,
      evidence_count: item.memory.evidence_count,
      score: item.score,
      reasons: item.reasons,
    })),
  };
}

function assertRecallContract(packet: MemoryPacket, eventId: string, backend: Backend): void {
  assert.equal(packet.reliable, true, `${backend}: recall is not reliable`);
  const contents = packet.items.map((item) => item.memory.content);
  for (const fact of FACTS) assert.ok(contents.includes(fact), `${backend}: recall omitted ${fact}`);
  assert.equal(contents.filter((content) => content.toLowerCase() === FACTS[0].toLowerCase()).length, 1);
  const evidence = packet.items.find((item) => item.memory.id === eventId);
  assert.ok(evidence, `${backend}: recall omitted immutable source evidence`);
  assert.equal(evidence.memory.layer, "archival");
  assert.ok(evidence.reasons.some((reason) => reason.channel === "evidence"));
  for (const item of packet.items.filter((candidate) => candidate.memory.id !== eventId)) {
    assert.equal(item.memory.archival_ref, eventId);
    assert.deepEqual(item.memory.source_event_ids, [eventId]);
    assert.equal(item.memory.belief_state ?? "active", "active");
  }
}

function flattenEmbeddingInputs(observed: EmbeddingObservation): string[] {
  return observed.calls.flatMap((call) => call.texts);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
