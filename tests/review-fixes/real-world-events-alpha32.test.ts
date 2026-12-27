import assert from "node:assert/strict";
import { test } from "node:test";
import {
  Nemos,
  adjudicateSemanticIdentityPairWithDiagnostics,
  diagnoseSemanticIdentityPair,
  type EventObservation,
  type LLMProvider,
  type RealWorldEvent,
  type SemanticIdentityPairSide,
} from "../../src/index.js";
import { canonicalPredicateKey, makeGroundingAliases } from "../../src/real-world-event-grounding.js";
import { visibilityKey } from "../../src/visibility.js";

test("alpha32 gate treats deterministic conflicts as hard and never calls a model", async () => {
  const left = side(event("left", "anchor:left"), "I attended Atlas on 2026-04-02", "attended", "I", ["Atlas"]);
  const right = side(event("right", "anchor:right", "2026-04-03"), "I attended Atlas on 2026-04-03", "attended", "I", ["Atlas"]);
  let calls = 0;
  const result = await adjudicateSemanticIdentityPairWithDiagnostics({ left, right }, {
    mode: "adjudicate",
    provider: provider(async () => {
      calls += 1;
      throw new Error("must not run");
    }),
  });

  assert.equal(result.decision, "distinct");
  assert.equal(result.diagnostic.classification, "hard_conflict");
  assert.equal(result.diagnostic.modelEligible, false);
  assert.equal(result.usedModel, false);
  assert.equal(calls, 0);
});

test("alpha32 gate enforces tenant isolation before semantic review", async () => {
  const left = side(event("left", "anchor:left"), "I attended Atlas on 2026-04-02", "attended", "I", ["Atlas"]);
  const right = side(event("right", "anchor:right"), "I attended Atlas on 2026-04-02", "attended", "I", ["Atlas"]);
  right.event.tenant_id = "tenant-b";
  right.observation.tenant_id = "tenant-b";
  let calls = 0;
  const result = await adjudicateSemanticIdentityPairWithDiagnostics({ left, right }, {
    mode: "adjudicate",
    provider: provider(async () => {
      calls += 1;
      throw new Error("must not run");
    }),
  });

  assert.equal(result.decision, "distinct");
  assert.equal(result.diagnostic.classification, "hard_conflict");
  assert.ok(result.diagnostic.codes.includes("hard_partition_mismatch"));
  assert.equal(result.usedModel, false);
  assert.equal(calls, 0);
});

test("alpha32 gate separates untrusted evidence from hard conflicts", () => {
  const left = side(event("left", "anchor:left"), "I attended Atlas on 2026-04-02", "attended", "I", ["Atlas"]);
  const right = side(event("right", "anchor:right"), "I attended Atlas on 2026-04-02", "attended", "I", ["Atlas"]);
  right.observation.asserted_attributes.quantity = 2;

  const diagnostic = diagnoseSemanticIdentityPair({ left, right });
  assert.equal(diagnostic.classification, "information_insufficient");
  assert.equal(diagnostic.modelEligible, false);
  assert.ok(diagnostic.codes.includes("insufficient_untrusted_evidence"));
  assert.equal(diagnostic.grounding.leftTrusted, true);
  assert.equal(diagnostic.grounding.rightTrusted, false);
});

test("alpha32 allows exact-time review when both grounded subjects are unknown", async () => {
  const left = side(event("left", "anchor:left", "2026-04-02", false), "attended Atlas on 2026-04-02", "attended", null, ["Atlas"]);
  const right = side(event("right", "anchor:right", "2026-04-02", false), "attended Atlas project on 2026-04-02", "attended", null, ["Atlas project"]);
  const diagnostic = diagnoseSemanticIdentityPair({ left, right });
  assert.equal(diagnostic.classification, "soft_difference");
  assert.equal(diagnostic.modelEligible, true);
  assert.ok(diagnostic.codes.includes("insufficient_subject"));

  let calls = 0;
  const result = await adjudicateSemanticIdentityPairWithDiagnostics({ left, right }, {
    mode: "adjudicate",
    provider: provider(async () => {
      calls += 1;
      return JSON.stringify({
        decision: "same",
        confidence: 0.8,
        left_quote: "attended Atlas",
        right_quote: "attended Atlas project",
      });
    }),
  });
  assert.equal(calls, 1);
  assert.equal(result.decision, "same");
  assert.equal(result.usedModel, true);
});

test("alpha32 keeps soft predicate differences reviewable and diagnostic mode model-free", async () => {
  const left = side(event("left", "anchor:left"), "I attended Atlas on 2026-04-02", "attended", "I", ["Atlas"]);
  const right = side(event("right", "anchor:right"), "I joined Atlas on 2026-04-02", "joined", "I", ["Atlas"]);
  const diagnostic = diagnoseSemanticIdentityPair({ left, right });
  assert.equal(diagnostic.classification, "soft_difference");
  assert.equal(diagnostic.modelEligible, true);
  assert.ok(diagnostic.codes.includes("soft_predicate_difference"));

  let calls = 0;
  const result = await adjudicateSemanticIdentityPairWithDiagnostics({ left, right }, {
    mode: "diagnostic",
    provider: provider(async () => {
      calls += 1;
      throw new Error("must not run");
    }),
  });
  assert.equal(result.decision, "possible");
  assert.equal(result.usedModel, false);
  assert.equal(calls, 0);
});

test("alpha32 adjudication does not bypass the sensitive-data boundary", async () => {
  const left = side(event("left", "anchor:left"), "I attended Atlas on 2026-04-02", "attended", "I", ["Atlas"]);
  const right = side(event("right", "anchor:right"), "I joined Atlas on 2026-04-02", "joined", "I", ["Atlas"]);
  left.source.sensitive = true;
  let calls = 0;
  const result = await adjudicateSemanticIdentityPairWithDiagnostics({ left, right }, {
    mode: "adjudicate",
    provider: provider(async () => {
      calls += 1;
      throw new Error("must not run");
    }),
  });
  assert.equal(result.decision, "possible");
  assert.equal(result.usedModel, false);
  assert.ok(result.reasons.includes("semantic_sensitive_external_blocked"));
  assert.equal(calls, 0);
});

test("alpha32 shadow observer diagnostic mode records gates without model use or merging", async () => {
  let extractionCalls = 0;
  let identityCalls = 0;
  const semanticProvider = provider(async (system) => {
    if (system.includes("Extract asserted real-world events")) {
      extractionCalls += 1;
      return JSON.stringify({ events: [] });
    }
    identityCalls += 1;
    throw new Error("identity model must not run in diagnostic mode");
  });
  const nemos = new Nemos({
    storage: { type: "memory" },
    llm: { provider: "custom", name: "unused", chat: async () => JSON.stringify({ memories: [] }) },
    features: {
      doubleCheck: false,
      autoLinking: false,
      realWorldEvents: {
        mode: "shadow",
        semanticExtraction: { mode: "llm", provider: semanticProvider },
        semanticIdentity: { mode: "diagnostic", maxPairsPerWrite: 4 },
      },
    },
    worker: { manualWorker: true },
  });
  try {
    const user = nemos.forUser("alice");
    const first = await user.ingest("I attended the Atlas planning meeting on 2026-04-02.", { skipAnalysis: true });
    await user.ingest("I attended the Atlas project meeting on 2026-04-02.", { skipAnalysis: true });
    const diagnostic = nemos.realWorldEventShadow().diagnose({
      tenantId: "default",
      userId: "alice",
      spaceId: first.archival.scope,
      visibilityKey: visibilityKey(first.archival, "alice"),
      viewer: { userId: "alice" },
      includeSensitive: true,
    });
    assert.equal(extractionCalls, 2);
    assert.equal(identityCalls, 0);
    assert.equal(diagnostic.events.length, 2);
    assert.ok(diagnostic.identity_assessments.some((assessment) => (
      assessment.decision === "possible"
      && assessment.resolver_version.includes("alpha.32")
      && assessment.reasons.some((reason) => (
        reason === "predicate_match" || reason.startsWith("soft_") || reason.startsWith("insufficient_")
      ))
    )));
  } finally {
    await nemos.close();
  }
});

function provider(chat: LLMProvider["chat"]): LLMProvider {
  return { name: "alpha32-test", modelId: "alpha32-test", chat };
}

function event(
  id: string,
  identityAnchor: string,
  date = "2026-04-02",
  withSubject = true,
): RealWorldEvent {
  return {
    id,
    tenant_id: "default",
    user_id: "alice",
    space_id: "global",
    visibility_key: "user:alice",
    event_type: "meeting",
    status: "candidate",
    time: {
      start: `${date}T00:00:00`,
      end: `${date}T23:59:59`,
      precision: "day",
      timezone: null,
      original_text: date,
      resolution: "explicit",
      confidence: 1,
    },
    location_entity_id: null,
    participants: withSubject
      ? [{ entity_id: "user:alice", role: "actor", resolution: "resolved" }]
      : [],
    attributes: { occurrence_state: "completed", identity_anchor: identityAnchor },
    confidence: 0.75,
    revision: 1,
    event_seq_min: 1,
    event_seq_max: 1,
    schema_version: 1,
    vocabulary_version: 1,
    resolver_version: "test",
    created_at: "2026-04-04T00:00:00.000Z",
    updated_at: "2026-04-04T00:00:00.000Z",
  };
}

function side(
  value: RealWorldEvent,
  content: string,
  predicate: string,
  subject: string | null,
  objects: string[],
): SemanticIdentityPairSide {
  const subjectKey = value.participants[0]?.entity_id ?? null;
  const observation: EventObservation = {
    id: `observation:${value.id}`,
    tenant_id: value.tenant_id,
    user_id: value.user_id,
    space_id: value.space_id,
    visibility_key: value.visibility_key,
    source_memory_id: `source:${value.id}`,
    source_write_event_id: `write:${value.id}`,
    source_fragment: { start: 0, end: content.length },
    direction: "supports",
    asserted_event_type: value.event_type,
    asserted_time: value.time,
    asserted_participants: value.participants,
    asserted_attributes: {
      occurrence_state: "completed",
      predicate,
      ...(subject === null ? {} : { subject }),
      objects,
      quantity: 1,
      aliases: makeGroundingAliases({
        predicateSurface: predicate,
        predicateKey: canonicalPredicateKey(predicate)!,
        subjectResolution: subject === null ? "unknown" : "explicit",
        subjectKey,
      }),
    },
    occurrence_ordinal: null,
    extractor: "test",
    extractor_version: "test",
    source_trust_tier: 2,
    idempotency_key: `key:${value.id}`,
    created_at: value.created_at,
    retracted_at: null,
  };
  return { event: value, observation, source: { content } };
}
