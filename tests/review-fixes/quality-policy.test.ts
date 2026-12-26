import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type Layer,
  type Memory,
} from "../../src/index.js";
import { applyDerivedQualityPolicy } from "../../src/derived-quality.js";

test("quality policy conservatively reclassifies one-time actions and temporary personal states", () => {
  const input = [
    memory("plan-en", "procedural", "I will take the brown shoes for care this weekend."),
    memory("plan-zh", "procedural", "我计划下周去店里试穿这两双鞋。"),
    memory("done", "procedural", "I finally cleaned my white sneakers last month."),
    memory("temporary", "personal_semantic", "I have worn the Vans almost every day since last week."),
    memory("choice", "personal_semantic", "我目前倾向于购买 Keen。"),
    memory("completed-personal", "personal_semantic", "I cleaned the balcony shoes."),
    memory("bounded-routine", "procedural", "I cleaned the shoes every day last week."),
  ];
  const result = applyDerivedQualityPolicy({
    archivalContent: "User: plans and recent actions",
    derived: input,
    archivalId: "event-a",
  });

  assert.deepEqual(result.derived.map((item) => item.layer), Array(7).fill("episodic"));
  assert.equal(result.decisions.length, 7);
  assert.deepEqual(input.map((item) => item.layer), [
    "procedural", "procedural", "procedural", "personal_semantic", "personal_semantic",
    "personal_semantic", "procedural",
  ], "the pure policy must not mutate alpha.22 cached input");
});

test("quality policy protects durable preferences, habits, methods, and exact factual qualifiers", () => {
  const protectedMemories = [
    memory("preference", "personal_semantic", "Ankle support is important to me."),
    memory("mixed-preference", "personal_semantic", "I always prefer trail shoes, including this week."),
    memory("habit", "personal_semantic", "我通常每周日清洁跑鞋。"),
    memory("method-en", "procedural", "When boots are wet, dry them at room temperature and never use direct heat."),
    memory("method-zh", "procedural", "鞋子湿后应在室温下晾干，避免直接热源。"),
    {
      ...memory("history", "semantic", "The previous limit was 30 days; it is not 45 days after 2026-07-01."),
      subject_id: "return-policy",
      predicate: "policy.window",
      object_json: { previous: 30, current: 45, negated: true },
      event_at: "2026-07-01T00:00:00.000Z",
      valid_at: "2026-07-01T00:00:00.000Z",
    },
  ];
  const snapshot = structuredClone(protectedMemories);
  const result = applyDerivedQualityPolicy({
    archivalContent: "unlabelled source",
    derived: protectedMemories,
    archivalId: "event-a",
  });

  assert.deepEqual(result.derived, snapshot);
  assert.deepEqual(result.decisions, []);
});

test("explicit assistant selection criteria remain reusable while real reminders remain episodic", () => {
  const criterion = memory(
    "criterion",
    "procedural",
    "Remember to choose metrics that are relevant to your case study and recommendations, and that align with your team's goals and objectives.",
  );
  const reminder = memory("reminder", "procedural", "Remember to take my shoes to the repair shop tomorrow.");
  const result = applyDerivedQualityPolicy({
    archivalContent: [
      "Assistant: Remember to choose metrics that are relevant to your case study and recommendations, and that align with your team's goals and objectives.",
      "User: Remember to take my shoes to the repair shop tomorrow.",
    ].join("\n"),
    derived: [criterion, reminder],
    archivalId: "event-a",
  });
  assert.equal(result.derived.find((item) => item.id === "criterion")?.layer, "procedural");
  assert.equal(result.derived.find((item) => item.id === "reminder")?.layer, "episodic");
});

test("long mixed transcripts and structured controlled facts are never keyword-reclassified or truncated", () => {
  const transcript = Array.from({ length: 260 }, (_, index) =>
    `${index % 2 === 0 ? "User" : "Assistant"}: This week I plan to use method ${index}, but I usually prefer stable option ${index}.`,
  ).join("\n");
  assert.ok(transcript.length > 14_000);
  const long = memory("long-transcript", "personal_semantic", transcript);
  const structured = {
    ...memory("controlled", "personal_semantic", "I currently work at GreenTech Industries."),
    predicate: "employment.employer",
    object_json: "GreenTech Industries",
  };
  const result = applyDerivedQualityPolicy({
    archivalContent: transcript,
    derived: [long, structured],
    archivalId: "event-a",
  });
  assert.equal(result.derived[0]?.layer, "personal_semantic");
  assert.equal(result.derived[0]?.content, transcript);
  assert.equal(result.derived[0]?.id, "long-transcript");
  assert.equal(result.derived[1]?.layer, "personal_semantic");
  assert.deepEqual(result.decisions, []);
});

test("clear assistant support is not retained as a user personal fact while unclear source is unchanged", () => {
  const advice = memory("advice", "personal_semantic", "Use a soft brush to clean the boots.");
  const clear = applyDerivedQualityPolicy({
    archivalContent: "User: I bought boots.\nAssistant: Use a soft brush to clean the boots.",
    derived: [advice],
    archivalId: "event-a",
  });
  assert.equal(clear.derived[0]?.layer, "procedural");
  assert.equal(clear.derived[0]?.type, "reference");
  assert.equal(clear.decisions[0]?.reason, "assistant_not_user_fact");

  const generalFact = memory("assistant-fact", "personal_semantic", "These boots use a Gore-Tex membrane.");
  const factual = applyDerivedQualityPolicy({
    archivalContent: "User: Tell me about these boots.\nAssistant: These boots use a Gore-Tex membrane.",
    derived: [generalFact],
    archivalId: "event-a",
  });
  assert.equal(factual.derived[0]?.layer, "semantic");
  assert.equal(factual.derived[0]?.type, "reference");

  const unclear = applyDerivedQualityPolicy({
    archivalContent: "A soft brush can clean boots.",
    derived: [advice],
    archivalId: "event-a",
  });
  assert.equal(unclear.derived[0]?.layer, "personal_semantic");
  assert.deepEqual(unclear.decisions, []);
});

test("only same-event strong equivalents merge and all source evidence is retained", () => {
  const first = {
    ...memory("first", "procedural", "Dry wet boots at room temperature!"),
    source_event_ids: ["event-a", "support-1"],
    source: { ...memory("x", "procedural", "x").source, perspectives: ["method" as const] },
  };
  const duplicate = {
    ...memory("duplicate", "procedural", "  Dry wet boots at room temperature!  "),
    source_event_ids: ["event-a", "support-2"],
    source: { ...first.source, perspectives: ["method" as const] },
  };
  const result = applyDerivedQualityPolicy({
    archivalContent: "",
    derived: [first, duplicate],
    archivalId: "event-a",
  });

  assert.equal(result.derived.length, 1);
  assert.deepEqual(result.derived[0]?.source_event_ids, ["event-a", "support-1", "support-2"]);
  assert.deepEqual(result.derived[0]?.source.perspectives, ["method"]);
  assert.equal(result.decisions[0]?.mergedIntoId, "first");
});

test("quality policy never merges different event, layer, time, subject, polarity, or numeric meaning", () => {
  const base = memory("base", "semantic", "Alex used 30 days of support.");
  const variants: Memory[] = [
    { ...memory("event", "semantic", base.content), archival_ref: "event-b", source_event_ids: ["event-b"] },
    memory("layer", "episodic", base.content),
    { ...memory("time", "semantic", base.content), event_at: "2026-08-01T00:00:00.000Z" },
    { ...memory("subject", "semantic", base.content), subject_id: "different-subject" },
    memory("polarity", "semantic", "Alex did not use 30 days of support."),
    memory("number", "semantic", "Alex used 45 days of support."),
    memory("case", "semantic", "ALEX used 30 days of support."),
    memory("symbol", "semantic", "Alex used 30+ days of support."),
    { ...memory("scope", "semantic", base.content), scope: "project:other" },
    { ...memory("visibility", "semantic", base.content), visibility: { owner: { kind: "team", id: "other" } } },
    { ...memory("data-subjects", "semantic", base.content), data_subject_ids: ["person:alex"] },
    { ...memory("source-subject", "semantic", base.content), source: { ...base.source, subject_id: "person:alex" } },
    { ...memory("speaker", "semantic", base.content), source: { ...base.source, speaker_id: "assistant" } },
    { ...memory("ownership", "semantic", base.content), ownership: { kind: "relational", consent_status: "explicit" } },
    { ...memory("validity", "semantic", base.content), valid_at: "2026-07-02T00:00:00.000Z" },
    { ...memory("invalidity", "semantic", base.content), invalid_at: "2026-07-03T00:00:00.000Z" },
    { ...memory("entities", "semantic", base.content), entities: ["Alex"] },
    { ...memory("corrects", "semantic", base.content), corrects: ["old-memory"] },
    { ...memory("supersedes", "semantic", base.content), supersedes: "old-memory" },
    { ...memory("state", "semantic", base.content), belief_state: "superseded" },
    { ...memory("type", "semantic", base.content), type: "reference" },
  ];
  const result = applyDerivedQualityPolicy({
    archivalContent: "",
    derived: [base, ...variants],
    archivalId: undefined,
  });
  assert.equal(result.derived.length, 1 + variants.length);
  assert.deepEqual(result.decisions, []);
});

test("quality policy has no output count cap", () => {
  const derived = Array.from({ length: 180 }, (_, index) =>
    memory(`distinct-${index}`, "episodic", `Distinct event evidence ${index} at item ${index}.`));
  const result = applyDerivedQualityPolicy({ archivalContent: "", derived, archivalId: "event-a" });
  assert.equal(result.derived.length, 180);
});

function memory(id: string, layer: Layer, content: string): Memory {
  return {
    id,
    layer,
    type: layer === "personal_semantic" ? "user" : "project",
    content,
    scope: "global",
    source: {
      authoritative: false,
      kind: "derived",
      origin: "quality-test",
      chain_depth: 1,
      extractor: "llm_inference",
    },
    arousal: { value: 0, signal_sources: [] },
    surprise: { value: 0, basis: "quality-test" },
    ownership: { kind: "self", consent_status: "implicit" },
    created_at: "2026-07-01T00:00:00.000Z",
    last_accessed: "2026-07-01T00:00:00.000Z",
    access_count: 0,
    stability: 1,
    schema_version: "0.7.5",
    generation: 1,
    archival_ref: "event-a",
    source_event_ids: ["event-a"],
  };
}
