import assert from "node:assert/strict";
import { test } from "node:test";
import { Nemos, type Memory, type Storage } from "../../src/index.js";
import { getMockCallCount, makeMockLLMConfig, resetMockCount } from "../helpers.js";

function createNemos(): Nemos {
  return new Nemos({
    storage: { type: "memory" },
    llm: makeMockLLMConfig(),
    features: { autoLinking: false },
    worker: { manualWorker: true },
  });
}

test("alpha.25 ranks direct evidence above adjacent background without changing the bounded set", async () => {
  resetMockCount();
  const nemos = createNemos();
  const user = nemos.forUser("alice");
  const directSource = await user.ingest(
    "Atlas launch decisions were approved in the source transcript.",
    { skipAnalysis: true },
  );
  const supportSource = await user.ingest(
    "A second Atlas launch record confirms the decision review.",
    { skipAnalysis: true },
  );
  const answer = await user.write({
    layer: "episodic",
    type: "user",
    content: "Atlas launch decisions were approved after review.",
    archival_ref: directSource.archival.id,
    source_event_ids: [directSource.archival.id],
    source: { authoritative: false, origin: "test:user", chain_depth: 1, extractor: "user_typed" },
  });
  const background = await user.write({
    layer: "procedural",
    type: "reference",
    content: "Atlas launch decisions use a general review checklist and background process.",
    source: { authoritative: false, origin: "test:reference", chain_depth: 1, extractor: "user_typed" },
  });
  const support = await user.write({
    layer: "episodic",
    type: "user",
    content: "The second Atlas launch record supports the approved decisions.",
    archival_ref: supportSource.archival.id,
    source_event_ids: [supportSource.archival.id],
    source: { authoritative: false, origin: "test:user", chain_depth: 1, extractor: "user_typed" },
  });
  const storage = nemos.raw().storage;
  storage.updateEntities("default", "alice", answer.layer, answer.id, ["Atlas Launch", "Decision Review"]);
  storage.updateEntities("default", "alice", support.layer, support.id, ["Atlas Launch", "Decision Review"]);
  const answerSourcesBefore = [...(answer.source_event_ids ?? [])];
  const supportSourcesBefore = [...(support.source_event_ids ?? [])];

  const originalSearchFts = storage.searchFts.bind(storage);
  storage.searchFts = ((tenantId, userId, query, layers, scope, topK, filter) => {
    if (tenantId !== "default" || userId !== "alice") {
      return originalSearchFts(tenantId, userId, query, layers, scope, topK, filter);
    }
    if (layers.length === 1 && layers[0] === "archival") return [directSource.archival];
    return [answer, background];
  }) as Storage["searchFts"];

  try {
    const packet = await user.recall("What evidence supports all Atlas launch decisions?", {
      maxResults: 5,
      maxTokens: 256,
      includeEvidence: true,
      includeRelated: true,
    });
    const ids = packet.items.map((item) => item.memory.id);
    const evidenceIndex = ids.indexOf(directSource.archival.id);
    const backgroundIndex = ids.indexOf(background.id);
    const supportItem = packet.items.find((item) => item.memory.id === support.id);

    assert.equal(packet.query_plan.algorithm_version, "0.7.5-alpha.26");
    assert.deepEqual(new Set(ids), new Set([
      answer.id,
      background.id,
      support.id,
      directSource.archival.id,
      supportSource.archival.id,
    ]));
    assert.ok(evidenceIndex >= 0 && evidenceIndex < backgroundIndex, JSON.stringify(ids));
    assert.equal(answer.archival_ref, directSource.archival.id);
    assert.equal(support.archival_ref, supportSource.archival.id);
    assert.deepEqual(answer.source_event_ids, answerSourcesBefore);
    assert.deepEqual(support.source_event_ids, supportSourcesBefore);
    assert.ok(supportItem?.reasons.some((reason) => reason.channel === "corroboration"));
    assert.ok(packet.items.length <= 5);
    assert.ok(packet.estimated_tokens <= 256);
    assert.equal(getMockCallCount(), 0);
  } finally {
    storage.searchFts = originalSearchFts;
    await nemos.close();
  }
});

test("alpha.25 direct-evidence ordering stays inside the calling user namespace", async () => {
  resetMockCount();
  const nemos = createNemos();
  const alice = nemos.forUser("alice");
  const bob = nemos.forUser("bob");
  const aliceEvidence = await alice.ingest(
    "Northstar release evidence records the approved launch decision.",
    { skipAnalysis: true },
  );
  const bobEvidence = await bob.ingest(
    "Northstar release evidence records a different private decision.",
    { skipAnalysis: true },
  );

  try {
    const packet = await alice.recall("What evidence records all Northstar release decisions?", {
      maxResults: 4,
      maxTokens: 256,
      includeEvidence: true,
    });
    const ids = packet.items.map((item) => item.memory.id);

    assert.ok(ids.includes(aliceEvidence.archival.id));
    assert.ok(!ids.includes(bobEvidence.archival.id));
    assert.ok(packet.items.length <= 4);
    assert.ok(packet.estimated_tokens <= 256);
    assert.equal(getMockCallCount(), 0);
  } finally {
    await nemos.close();
  }
});

test("alpha.25 keeps a source-supported semantic answer ahead of its archival evidence", async () => {
  resetMockCount();
  const nemos = createNemos();
  const user = nemos.forUser("alice");
  const source = await user.ingest("The source contains the Sunday rotation for Admon.", {
    skipAnalysis: true,
    contentDate: "2023-05-24T16:21:00Z",
  });
  const answer = await user.write({
    layer: "semantic",
    type: "reference",
    content: "Sunday, 8 am - 4 pm (Day Shift): Admon",
    archival_ref: source.archival.id,
    eventAt: "2023-05-24T16:21:00Z",
    specificity: "temporary",
    source: { authoritative: false, origin: "test", chain_depth: 1 },
  });

  try {
    const packet = await user.recall("What was the shift rotation for Admon on Sunday?", {
      now: "2026-07-25T00:00:00Z",
      maxResults: 4,
      maxTokens: 256,
    });
    const ids = packet.items.map((item) => item.memory.id);

    assert.equal(ids[0], answer.id);
    assert.ok(ids.includes(source.archival.id));
    assert.ok(packet.estimated_tokens <= 256);
    assert.equal(getMockCallCount(), 0);
  } finally {
    await nemos.close();
  }
});
