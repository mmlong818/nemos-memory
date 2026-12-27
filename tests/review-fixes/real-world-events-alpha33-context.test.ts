import assert from "node:assert/strict";
import { test } from "node:test";
import { adjudicateSemanticIdentityPair } from "../../src/real-world-event-alpha31.js";
import {
  adjudicateSemanticIdentityPairWithDiagnostics,
  diagnoseSemanticIdentityPair,
} from "../../src/real-world-event-alpha32.js";
import { recoverEventContext } from "../../src/real-world-event-context.js";
import { canonicalPredicateKey, makeGroundingAliases } from "../../src/real-world-event-grounding.js";
import type { EventObservation, EventOccurrenceState, LLMProvider, RealWorldEvent } from "../../src/types.js";

test("alpha33 recovers auditable subject and time only from adjacent same-source continuation", () => {
  const left = side({
    id: "left",
    content: "I attended Atlas on 2026-04-02.",
    fragment: "I attended Atlas on 2026-04-02",
    predicate: "attended",
    subject: "I",
    objects: ["Atlas"],
    date: "2026-04-02",
  });
  const right = side({
    id: "right",
    content: "I attended planning on 2026-04-02. Then joined Atlas.",
    fragment: "Then joined Atlas",
    predicate: "joined",
    subject: null,
    objects: ["Atlas"],
  });

  const context = recoverEventContext({ left, right });
  assert.equal(context.samePartition, true);
  assert.equal(context.right.subjectKey, "user:alice");
  assert.equal(context.right.timeKey, "2026-04-02");
  assert.ok(context.right.anchors.some((value) => (
    value.kind === "subject"
    && value.quote === "I"
    && value.origin === "same_source_context"
    && value.sourceMemoryId === "source:right"
  )));
  assert.ok(context.right.anchors.some((value) => (
    value.kind === "time"
    && value.quote === "2026-04-02"
    && value.origin === "same_source_context"
  )));
  assert.equal(context.shared.hasDiscriminatingEvidence, true);
  assert.ok(context.shared.evidenceCount >= 3);
});

test("alpha33 supports Chinese continuation but rejects impossible context dates", () => {
  const valid = side({
    id: "valid-zh", content: "我在2026年4月2日参加会议。然后参加Atlas。", fragment: "然后参加Atlas",
    predicate: "参加", subject: null, objects: ["Atlas"],
  });
  const peer = side({
    id: "peer-zh", content: "我在2026-04-02参加Atlas。", fragment: "我在2026-04-02参加Atlas",
    predicate: "参加", subject: "我", objects: ["Atlas"], date: "2026-04-02",
  });
  assert.equal(recoverEventContext({ left: peer, right: valid }).right.timeKey, "2026-04-02");

  const invalid = side({
    id: "invalid-date", content: "I attended on 2026-02-31. Then joined Atlas.", fragment: "Then joined Atlas",
    predicate: "joined", subject: null, objects: ["Atlas"],
  });
  const context = recoverEventContext({ left: peer, right: invalid });
  assert.equal(context.right.subjectKey, "user:alice");
  assert.equal(context.right.timeKey, null);
});

test("alpha33 does not recover context across authorization partitions", () => {
  const left = side({ id: "left", content: "I attended Atlas.", fragment: "I attended Atlas", predicate: "attended", subject: "I", objects: ["Atlas"] });
  const right = side({ id: "right", content: "I attended planning. Then joined Atlas.", fragment: "Then joined Atlas", predicate: "joined", subject: null, objects: ["Atlas"] });
  right.event.space_id = "private:b";
  right.observation.space_id = "private:b";

  const context = recoverEventContext({ left, right });
  assert.equal(context.samePartition, false);
  assert.deepEqual(context.hardConflicts, ["partition_mismatch"]);
  const diagnostic = diagnoseSemanticIdentityPair({ left, right });
  assert.equal(diagnostic.classification, "hard_conflict");
  assert.equal(diagnostic.modelEligible, false);
});

test("alpha33 treats negation and state changes as statement differences, not identity conflicts", async () => {
  const left = side({ id: "left", content: "I attended Atlas on 2026-04-02.", fragment: "I attended Atlas on 2026-04-02", predicate: "attended", subject: "I", objects: ["Atlas"], date: "2026-04-02" });
  const right = side({ id: "right", content: "I did not attend Atlas on 2026-04-02.", fragment: "I did not attend Atlas on 2026-04-02", predicate: "attend", subject: "I", objects: ["Atlas"], date: "2026-04-02", state: "negated" });

  const diagnostic = diagnoseSemanticIdentityPair({ left, right });
  assert.notEqual(diagnostic.classification, "hard_conflict");
  assert.ok(diagnostic.codes.includes("soft_negated_observation"));

  let calls = 0;
  const result = await adjudicateSemanticIdentityPairWithDiagnostics({ left, right }, {
    mode: "adjudicate",
    provider: provider(async () => {
      calls += 1;
      return JSON.stringify({
        decision: "same",
        confidence: 0.85,
        left_quote: "attended Atlas",
        right_quote: "attend Atlas",
      });
    }),
  });
  assert.equal(calls, 1);
  assert.equal(result.decision, "same");
});

test("alpha33 keeps explicitly grounded subject mismatch as a real hard conflict", () => {
  const left = side({ id: "left", content: "I attended Atlas on 2026-04-02.", fragment: "I attended Atlas on 2026-04-02", predicate: "attended", subject: "I", objects: ["Atlas"], date: "2026-04-02" });
  const right = side({ id: "right", content: "Bob attended Atlas on 2026-04-02.", fragment: "Bob attended Atlas on 2026-04-02", predicate: "attended", subject: "Bob", subjectKey: "person:bob", objects: ["Atlas"], date: "2026-04-02" });
  const diagnostic = diagnoseSemanticIdentityPair({ left, right });
  assert.equal(diagnostic.classification, "hard_conflict");
  assert.ok(diagnostic.codes.includes("hard_grounded_subject_mismatch"));
});

test("alpha33 downgrades model same when only one identity signal exists", async () => {
  const left = side({ id: "left", content: "occurred", fragment: "occurred", predicate: "occurred", subject: null, objects: [], eventType: "incident" });
  const right = side({ id: "right", content: "occurred", fragment: "occurred", predicate: "occurred", subject: null, objects: [], eventType: "incident" });
  let calls = 0;
  const result = await adjudicateSemanticIdentityPair({ left, right }, {
    provider: provider(async () => {
      calls += 1;
      return JSON.stringify({ decision: "same", confidence: 0.9, left_quote: "occurred", right_quote: "occurred" });
    }),
  });
  assert.equal(calls, 1);
  assert.equal(result.decision, "possible");
  assert.ok(result.reasons.includes("semantic_same_lacks_multiple_evidence"));
});

function provider(chat: LLMProvider["chat"]): LLMProvider {
  return { name: "alpha33-context-test", modelId: "alpha33-context-test", chat };
}

function side(input: {
  id: string;
  content: string;
  fragment: string;
  predicate: string;
  subject: string | null;
  subjectKey?: string;
  objects: string[];
  date?: string;
  state?: EventOccurrenceState;
  eventType?: string;
}) {
  const start = input.content.indexOf(input.fragment);
  assert.ok(start >= 0);
  const state = input.state ?? "completed";
  const subjectKey = input.subject === null ? null : (input.subjectKey ?? "user:alice");
  const eventType = input.eventType ?? "meeting";
  const time = input.date ? {
    start: `${input.date}T00:00:00`, end: `${input.date}T23:59:59`, precision: "day" as const,
    timezone: null, original_text: input.date, resolution: "explicit" as const, confidence: 1,
  } : {
    start: null, end: null, precision: "unknown" as const, timezone: null,
    resolution: "unknown" as const, confidence: 0,
  };
  const participants = subjectKey
    ? [{ entity_id: subjectKey, role: "actor" as const, resolution: "resolved" as const }]
    : [];
  const event: RealWorldEvent = {
    id: input.id, tenant_id: "default", user_id: "alice", space_id: "global", visibility_key: "user:alice",
    event_type: eventType, status: "candidate", time, location_entity_id: null, participants,
    attributes: { occurrence_state: state, identity_anchor: null }, confidence: 0.75, revision: 1,
    event_seq_min: 1, event_seq_max: 1, schema_version: 1, vocabulary_version: 1, resolver_version: "test",
    created_at: "2026-04-04T00:00:00.000Z", updated_at: "2026-04-04T00:00:00.000Z",
  };
  const observation: EventObservation = {
    id: `observation:${input.id}`, tenant_id: "default", user_id: "alice", space_id: "global",
    visibility_key: "user:alice", source_memory_id: `source:${input.id}`, source_write_event_id: `write:${input.id}`,
    source_fragment: { start, end: start + input.fragment.length },
    direction: state === "negated" ? "contradicts" : state === "cancelled" ? "updates" : "supports",
    asserted_event_type: eventType, asserted_time: time, asserted_participants: participants,
    asserted_attributes: {
      occurrence_state: state, predicate: input.predicate, ...(input.subject === null ? {} : { subject: input.subject }),
      objects: input.objects, quantity: 1,
      aliases: makeGroundingAliases({
        predicateSurface: input.predicate,
        predicateKey: canonicalPredicateKey(input.predicate)!,
        subjectResolution: input.subject === null ? "unknown" : "explicit",
        subjectKey,
      }),
    },
    occurrence_ordinal: null, extractor: "test", extractor_version: "test", source_trust_tier: 2,
    idempotency_key: `key:${input.id}`, created_at: event.created_at, retracted_at: null,
  };
  return { event, observation, source: { content: input.content } };
}
