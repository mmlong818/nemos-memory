import assert from "node:assert/strict";
import { test } from "node:test";
import type { SemanticIdentityPairSide } from "../../src/real-world-event-alpha31.js";
import { deriveEventRelations } from "../../src/real-world-event-alpha33.js";
import { adjudicateEventRelations } from "../../src/real-world-event-alpha34.js";
import { canonicalPredicateKey, makeGroundingAliases } from "../../src/real-world-event-grounding.js";
import type { EventObservation, LLMProvider, RealWorldEvent } from "../../src/types.js";

test("alpha34 sync derivation resolves a bounded cross-source anaphoric direction with bilateral evidence", () => {
  const cause = side({
    id: "cause",
    content: "The Orion outage started.",
    predicate: "started",
    objects: [],
    eventType: "incident",
    createdAt: "2026-04-02T00:00:00.000Z",
  });
  const effect = side({
    id: "effect",
    content: "That caused the Orion deployment failure.",
    predicate: "caused",
    objects: ["Orion deployment failure"],
    eventType: "incident",
    createdAt: "2026-04-03T00:00:00.000Z",
  });
  const result = deriveEventRelations({ left: effect, right: cause });
  assert.equal(result.eventRelation, "caused_by");
  assert.deepEqual(result.evidence.map((item) => item.side).sort(), ["left", "right"]);
  assert.ok(result.reasons.includes("explicit_causation_cross_source_reference"));
});

test("alpha34 sync derivation links a cross-source statement reference without losing either source", () => {
  const previous = side({
    id: "previous-statement",
    content: "The Orion launch happened.",
    predicate: "happened",
    objects: [],
    eventType: "launch",
    createdAt: "2026-04-02T00:00:00.000Z",
  });
  const current = side({
    id: "current-statement",
    content: "That was incorrect about the Orion launch.",
    predicate: "incorrect",
    objects: ["Orion launch"],
    eventType: "launch",
    createdAt: "2026-04-03T00:00:00.000Z",
  });
  const result = deriveEventRelations({ left: current, right: previous });
  assert.equal(result.statementRelation, "negates");
  assert.deepEqual(result.evidence.map((item) => item.source_id).sort(), [
    "source:current-statement",
    "source:previous-statement",
  ]);
  assert.ok(result.reasons.includes("explicit_negation_cross_source_reference"));
});

test("alpha34 semantic proposal is accepted only after independent direction and bilateral quote verification", async () => {
  const pair = causalPair();
  let calls = 0;
  const result = await adjudicateEventRelations(pair, {
    provider: provider(() => {
      calls += 1;
      return {
        statement_relation: "unknown",
        event_relation: "caused_by",
        left_quote: pair.left.source.content,
        right_quote: pair.right.source.content,
      };
    }),
  });
  assert.equal(calls, 1);
  assert.equal(result.statementRelation, "unknown");
  assert.equal(result.eventRelation, "caused_by");
  assert.deepEqual(result.evidence.map((item) => item.side), ["left", "right"]);
  assert.deepEqual(result.evidence.map((item) => item.excerpt), [
    pair.left.source.content,
    pair.right.source.content,
  ]);
  assert.ok(result.reasons.includes("semantic_relation_independently_verified"));
});

test("alpha34 independently verifies semantic cross-source anaphora in left-relative-to-right direction", async () => {
  const pair = {
    left: side({
      id: "anaphoric-effect",
      content: "That was responsible for the Orion deployment failure.",
      predicate: "responsible",
      objects: ["Orion deployment failure"],
      eventType: "incident",
      createdAt: "2026-04-03T00:00:00.000Z",
    }),
    right: side({
      id: "anaphoric-cause",
      content: "The Orion outage happened.",
      predicate: "happened",
      objects: [],
      eventType: "incident",
      createdAt: "2026-04-02T00:00:00.000Z",
    }),
  };
  const result = await adjudicateEventRelations(pair, {
    provider: provider(() => ({
      statement_relation: "unknown",
      event_relation: "caused_by",
      left_quote: pair.left.source.content,
      right_quote: pair.right.source.content,
    })),
  });
  assert.equal(result.eventRelation, "caused_by");
  assert.ok(result.reasons.includes("semantic_relation_independently_verified"));
});

test("alpha34 rejects a model-proposed reverse direction and fabricated quote", async () => {
  const pair = causalPair();
  const reversed = await adjudicateEventRelations(pair, {
    provider: provider(() => ({
      statement_relation: "unknown",
      event_relation: "causes",
      left_quote: pair.left.source.content,
      right_quote: pair.right.source.content,
    })),
  });
  assert.equal(reversed.eventRelation, "unknown");
  assert.ok(reversed.reasons.includes("semantic_relation_direction_not_verified"));

  const fabricated = await adjudicateEventRelations(pair, {
    provider: provider(() => ({
      statement_relation: "unknown",
      event_relation: "caused_by",
      left_quote: "The outage definitely caused everything.",
      right_quote: pair.right.source.content,
    })),
  });
  assert.equal(fabricated.eventRelation, "unknown");
  assert.ok(fabricated.reasons.includes("semantic_relation_proposal_not_grounded"));
});

test("alpha34 blocks sensitive, revoked, and cross-partition pairs before provider use", async () => {
  for (const [label, mutate, reason] of [
    ["sensitive", (pair: ReturnType<typeof causalPair>) => { pair.left.source.sensitive = true; }, "semantic_relation_sensitive_external_blocked"],
    ["revoked", (pair: ReturnType<typeof causalPair>) => { pair.left.observation.retracted_at = "2026-04-04T00:00:00.000Z"; }, "relation_evidence_not_grounded"],
    ["partition", (pair: ReturnType<typeof causalPair>) => { pair.left.event.space_id = "other"; pair.left.observation.space_id = "other"; }, "relation_partition_mismatch"],
  ] as const) {
    const pair = causalPair();
    mutate(pair);
    let calls = 0;
    const result = await adjudicateEventRelations(pair, {
      provider: provider(() => {
        calls += 1;
        return {};
      }),
    });
    assert.equal(calls, 0, label);
    assert.ok(result.reasons.includes(reason), label);
    assert.equal(result.eventRelation, "unknown", label);
  }
});

test("alpha34 allows explicit sensitive opt-in and falls back on timeout", async () => {
  const sensitivePair = causalPair();
  sensitivePair.right.source.sensitive = true;
  let calls = 0;
  const accepted = await adjudicateEventRelations(sensitivePair, {
    allowSensitive: true,
    provider: provider(() => {
      calls += 1;
      return {
        statement_relation: "unknown",
        event_relation: "caused_by",
        left_quote: sensitivePair.left.source.content,
        right_quote: sensitivePair.right.source.content,
      };
    }),
  });
  assert.equal(calls, 1);
  assert.equal(accepted.eventRelation, "caused_by");

  const timedOut = await adjudicateEventRelations(causalPair(), {
    timeoutMs: 10,
    provider: {
      name: "alpha34-timeout",
      chat: async (_system, _user, options) => new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => resolve("{}"), 1_000);
        options?.signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(new Error("aborted"));
        }, { once: true });
      }),
    },
  });
  assert.equal(timedOut.eventRelation, "unknown");
  assert.ok(timedOut.reasons.includes("semantic_relation_channel_failure"));
});

function causalPair(): { left: SemanticIdentityPairSide; right: SemanticIdentityPairSide } {
  return {
    left: side({
      id: "effect",
      content: "The Orion deployment failure was attributable to the Orion outage.",
      predicate: "attributable",
      objects: ["outage"],
      eventType: "failure",
      createdAt: "2026-04-03T00:00:00.000Z",
    }),
    right: side({
      id: "cause",
      content: "The Orion outage happened.",
      predicate: "happened",
      objects: [],
      eventType: "incident",
      createdAt: "2026-04-02T00:00:00.000Z",
    }),
  };
}

function provider(response: () => unknown): LLMProvider {
  return {
    name: "alpha34-test",
    modelId: "custom:alpha34-test-v1",
    chat: async () => JSON.stringify(response()),
  };
}

function side(options: {
  id: string;
  content: string;
  predicate: string;
  objects: string[];
  eventType: string;
  createdAt: string;
}): SemanticIdentityPairSide {
  const predicateKey = canonicalPredicateKey(options.predicate)!;
  const event: RealWorldEvent = {
    id: options.id,
    tenant_id: "default",
    user_id: "alice",
    space_id: "global",
    visibility_key: "user:alice",
    event_type: options.eventType,
    status: "candidate",
    time: {
      start: null,
      end: null,
      precision: "unknown",
      timezone: null,
      resolution: "unknown",
      confidence: 0,
    },
    location_entity_id: null,
    participants: [],
    attributes: { occurrence_state: "completed", identity_anchor: options.objects[0] },
    confidence: 0.8,
    revision: 1,
    event_seq_min: 1,
    event_seq_max: 1,
    schema_version: 1,
    vocabulary_version: 1,
    resolver_version: "alpha34-test",
    created_at: options.createdAt,
    updated_at: options.createdAt,
  };
  const observation: EventObservation = {
    id: `observation:${options.id}`,
    tenant_id: event.tenant_id,
    user_id: event.user_id,
    space_id: event.space_id,
    visibility_key: event.visibility_key,
    source_memory_id: `source:${options.id}`,
    source_write_event_id: `write:${options.id}`,
    source_fragment: { start: 0, end: options.content.length },
    direction: "supports",
    asserted_event_type: options.eventType,
    asserted_time: event.time,
    asserted_participants: [],
    asserted_attributes: {
      occurrence_state: "completed",
      predicate: options.predicate,
      objects: options.objects,
      quantity: 1,
      aliases: makeGroundingAliases({
        predicateSurface: options.predicate,
        predicateKey,
        subjectResolution: "unknown",
        subjectKey: null,
      }),
    },
    occurrence_ordinal: null,
    extractor: "alpha34-test",
    extractor_version: "alpha34-test",
    source_trust_tier: 2,
    idempotency_key: `key:${options.id}`,
    created_at: options.createdAt,
    retracted_at: null,
  };
  return { event, observation, source: { content: options.content } };
}
