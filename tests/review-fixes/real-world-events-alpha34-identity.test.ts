import assert from "node:assert/strict";
import { test } from "node:test";
import { adjudicateSemanticIdentityPair } from "../../src/real-world-event-alpha31.js";
import { diagnoseSemanticIdentityPair } from "../../src/real-world-event-alpha32.js";
import { recoverEventContext } from "../../src/real-world-event-context.js";
import { canonicalPredicateKey, makeGroundingAliases } from "../../src/real-world-event-grounding.js";
import type { EventObservation, LLMProvider, RealWorldEvent } from "../../src/types.js";

test("alpha34 core-object differences block same and permit grounded model distinct", async () => {
  const left = side({ id: "left", content: "I repaired service A on 2026-04-02", predicate: "repaired", subject: "I", objects: ["service A"], date: "2026-04-02" });
  const right = side({ id: "right", content: "I repaired service B on 2026-04-02", predicate: "repaired", subject: "I", objects: ["service B"], date: "2026-04-02" });
  const context = recoverEventContext({ left, right });
  assert.equal(context.shared.coreObjectConflict, true);
  assert.equal(context.shared.sameEligible, false);
  assert.equal(context.shared.distinctEligible, true);
  left.event.attributes.identity_anchor = "legacy-shared-anchor";
  right.event.attributes.identity_anchor = "legacy-shared-anchor";
  assert.equal(diagnoseSemanticIdentityPair({ left, right }).modelEligible, true);

  const rejectedSame = await adjudicateSemanticIdentityPair({ left, right }, {
    provider: provider(async () => JSON.stringify({
      decision: "same", confidence: 0.95, left_quote: "service A", right_quote: "service B",
    })),
  });
  assert.equal(rejectedSame.decision, "possible");
  assert.ok(rejectedSame.reasons.includes("semantic_same_lacks_discriminating_evidence"));

  const acceptedDistinct = await adjudicateSemanticIdentityPair({ left, right }, {
    provider: provider(async () => JSON.stringify({
      decision: "distinct", confidence: 0.92, left_quote: "service A", right_quote: "service B",
    })),
  });
  assert.equal(acceptedDistinct.decision, "distinct");
  assert.equal(acceptedDistinct.usedModel, true);
});

test("alpha34 unique identifiers dominate generic object similarity", async () => {
  const left = side({ id: "left-id", content: "I repaired order ID A-100 on 2026-04-02", predicate: "repaired", subject: "I", objects: ["order ID A-100"], date: "2026-04-02" });
  const same = side({ id: "same-id", content: "I repaired order ID A-100 on 2026-04-02", predicate: "repaired", subject: "I", objects: ["order ID A-100"], date: "2026-04-02" });
  const different = side({ id: "different-id", content: "I repaired order ID B-200 on 2026-04-02", predicate: "repaired", subject: "I", objects: ["order ID B-200"], date: "2026-04-02" });
  assert.equal(recoverEventContext({ left, right: same }).shared.uniqueIdentifierMatch, true);
  const conflict = recoverEventContext({ left, right: different });
  assert.equal(conflict.shared.uniqueIdentifierConflict, true);
  assert.ok(conflict.hardConflicts.includes("unique_identifier_mismatch"));
  let calls = 0;
  const result = await adjudicateSemanticIdentityPair({ left, right: different }, {
    provider: provider(async () => {
      calls += 1;
      throw new Error("must not call model for conflicting identifiers");
    }),
  });
  assert.equal(result.decision, "distinct");
  assert.equal(calls, 0);
});

test("alpha34 treats negation as polarity and explicit repetition as occurrence evidence", () => {
  const completed = side({ id: "completed", content: "I repaired Atlas on 2026-04-02", predicate: "repaired", subject: "I", objects: ["Atlas"], date: "2026-04-02" });
  const negated = side({ id: "negated", content: "I did not repair Atlas on 2026-04-02", predicate: "repair", subject: "I", objects: ["Atlas"], date: "2026-04-02", state: "negated" });
  const polarity = recoverEventContext({ left: completed, right: negated });
  assert.equal(polarity.shared.polarityDifference, true);
  assert.equal(polarity.shared.sameEligible, true, "polarity must not create an identity conflict");

  const repeated = side({ id: "repeated", content: "I repaired Atlas again on 2026-04-02", predicate: "repaired", subject: "I", objects: ["Atlas"], date: "2026-04-02" });
  const repetition = recoverEventContext({ left: completed, right: repeated });
  assert.equal(repetition.shared.explicitRepetition, true);
  assert.equal(repetition.shared.sameEligible, false);
  assert.equal(repetition.shared.distinctEligible, true);
});

test("alpha34 recovers cross-message subject and time only through an explicit unambiguous reference", () => {
  const antecedent = side({ id: "antecedent", content: "I repaired Atlas on 2026-04-02", predicate: "repaired", subject: "I", objects: ["Atlas"], date: "2026-04-02" });
  const reference = side({ id: "reference", content: "That event repaired Atlas", predicate: "repaired", subject: null, objects: ["Atlas"] });
  const recovered = recoverEventContext({ left: antecedent, right: reference });
  assert.equal(recovered.right.subjectKey, "user:alice");
  assert.equal(recovered.right.timeKey, "2026-04-02");
  assert.equal(recovered.shared.pairedReference, true);
  assert.equal(recovered.shared.sameEligible, true);
  assert.ok(recovered.right.anchors.some((value) => (
    value.origin === "paired_source_reference"
    && value.quote === "That event"
    && value.sourceMemoryId === "source:reference"
  )));

  const ambiguous = side({ id: "ambiguous", content: "Maybe that event repaired Atlas", predicate: "repaired", subject: null, objects: ["Atlas"] });
  assert.equal(recoverEventContext({ left: antecedent, right: ambiguous }).shared.pairedReference, false);
  const repeated = side({ id: "again-reference", content: "That event happened again", predicate: "happened", subject: null, objects: [] });
  assert.equal(recoverEventContext({ left: antecedent, right: repeated }).shared.pairedReference, false);

  const denied = side({ id: "denied", content: "That event repaired Atlas", predicate: "repaired", subject: null, objects: ["Atlas"] });
  denied.event.space_id = "private:other";
  denied.observation.space_id = "private:other";
  assert.equal(recoverEventContext({ left: antecedent, right: denied }).right.subjectKey, null);

  const retracted = side({ id: "retracted", content: "That event repaired Atlas", predicate: "repaired", subject: null, objects: ["Atlas"] });
  retracted.observation.retracted_at = "2026-04-03T00:00:00.000Z";
  assert.equal(recoverEventContext({ left: antecedent, right: retracted }).right.trusted, false);
});

function provider(chat: LLMProvider["chat"]): LLMProvider {
  return { name: "alpha34-identity-test", modelId: "alpha34-identity-test", chat };
}

function side(input: {
  id: string;
  content: string;
  predicate: string;
  subject: string | null;
  objects: string[];
  date?: string;
  state?: "completed" | "negated";
}) {
  const state = input.state ?? "completed";
  const time: RealWorldEvent["time"] = input.date ? {
    start: `${input.date}T00:00:00`, end: `${input.date}T23:59:59`, precision: "day",
    timezone: null, original_text: input.date, resolution: "explicit", confidence: 1,
  } : { start: null, end: null, precision: "unknown", timezone: null, resolution: "unknown", confidence: 0 };
  const participants = input.subject
    ? [{ entity_id: "user:alice", role: "actor", resolution: "resolved" as const }]
    : [];
  const event: RealWorldEvent = {
    id: input.id, tenant_id: "default", user_id: "alice", space_id: "global", visibility_key: "user:alice",
    event_type: "task_execution", status: "candidate", time, location_entity_id: null, participants,
    attributes: { occurrence_state: state, identity_anchor: null }, confidence: 0.8, revision: 1,
    event_seq_min: 1, event_seq_max: 1, schema_version: 1, vocabulary_version: 1, resolver_version: "test",
    created_at: "2026-04-03T00:00:00.000Z", updated_at: "2026-04-03T00:00:00.000Z",
  };
  const observation: EventObservation = {
    id: `observation:${input.id}`, tenant_id: "default", user_id: "alice", space_id: "global",
    visibility_key: "user:alice", source_memory_id: `source:${input.id}`, source_write_event_id: `write:${input.id}`,
    source_fragment: { start: 0, end: input.content.length }, direction: state === "negated" ? "contradicts" : "supports",
    asserted_event_type: event.event_type, asserted_time: time, asserted_participants: participants,
    asserted_attributes: {
      occurrence_state: state, predicate: input.predicate, ...(input.subject ? { subject: input.subject } : {}),
      objects: input.objects, quantity: 1,
      aliases: makeGroundingAliases({
        predicateSurface: input.predicate,
        predicateKey: canonicalPredicateKey(input.predicate)!,
        subjectResolution: input.subject ? "explicit" : "unknown",
        subjectKey: input.subject ? "user:alice" : null,
      }),
    },
    occurrence_ordinal: null, extractor: "test", extractor_version: "test", source_trust_tier: 2,
    idempotency_key: `key:${input.id}`, created_at: event.created_at, retracted_at: null,
  };
  return { event, observation, source: { content: input.content } };
}
