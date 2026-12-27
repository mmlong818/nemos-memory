import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  Nemos,
  deriveEventRelations,
  type EventObservation,
  type RealWorldEvent,
  type SemanticIdentityPairSide,
} from "../../src/index.js";
import { canonicalPredicateKey, makeGroundingAliases } from "../../src/real-world-event-grounding.js";
import { visibilityKey } from "../../src/visibility.js";

test("alpha33 derives statement relations independently from event relations", () => {
  const previous = side({
    id: "previous",
    content: "I attended the Atlas meeting on 2026-04-02.",
    predicate: "attended",
    objects: ["Atlas meeting"],
    date: "2026-04-02",
  });
  const cases = [
    ["I attended the Atlas meeting on 2026-04-02.", "supports", "supports"],
    ["I did not attend the Atlas meeting on 2026-04-02.", "contradicts", "negates"],
    ["Correction: I attended the Atlas meeting on 2026-04-02.", "supports", "corrects"],
    ["I withdraw my earlier statement that I attended the Atlas meeting on 2026-04-02.", "retracts", "withdraws"],
    ["Update: I attended the Atlas meeting on 2026-04-02.", "updates", "updates"],
  ] as const;
  for (const [content, direction, expected] of cases) {
    const current = side({
      id: expected,
      content,
      predicate: expected === "negates" ? "attend" : "attended",
      objects: ["Atlas meeting"],
      date: "2026-04-02",
      direction,
      state: expected === "negates" ? "negated" : "completed",
    });
    const result = deriveEventRelations({ left: current, right: previous });
    assert.equal(result.statementRelation, expected, content);
    assert.ok(result.evidence.length > 0, content);
  }
});

test("alpha33 derives directional event relations only from grounded evidence", () => {
  const outage = side({
    id: "outage",
    content: "The outage caused the deployment failure.",
    predicate: "outage",
    objects: ["deployment failure"],
    eventType: "incident",
  });
  const failure = side({
    id: "failure",
    content: "The deployment failure occurred.",
    predicate: "failure",
    objects: [],
    eventType: "failure",
  });
  assert.equal(deriveEventRelations({ left: outage, right: failure }).eventRelation, "causes");
  assert.equal(deriveEventRelations({ left: failure, right: outage }).eventRelation, "caused_by");
  const passiveFailure = side({
    id: "passive-failure",
    content: "The deployment failure was caused by the outage.",
    predicate: "failure",
    objects: ["outage"],
    eventType: "failure",
  });
  assert.equal(deriveEventRelations({ left: passiveFailure, right: outage }).eventRelation, "caused_by");
  assert.equal(deriveEventRelations({ left: outage, right: passiveFailure }).eventRelation, "causes");

  const early = side({
    id: "early",
    content: "Mina deployed Orion on 2026-04-02.",
    predicate: "deployed",
    objects: ["Orion"],
    date: "2026-04-02",
    eventType: "deployment",
  });
  const late = side({
    id: "late",
    content: "Mina reviewed Orion on 2026-04-03.",
    predicate: "reviewed",
    objects: ["Orion"],
    date: "2026-04-03",
    eventType: "review",
  });
  assert.equal(deriveEventRelations({ left: early, right: late }).eventRelation, "precedes");
  assert.equal(deriveEventRelations({ left: late, right: early }).eventRelation, "follows");

  const scheduled = side({
    id: "scheduled",
    content: "The meeting for Atlas is scheduled on 2026-04-02.",
    predicate: "meeting",
    objects: ["Atlas"],
    date: "2026-04-02",
    eventType: "meeting",
  });
  const cancelled = side({
    id: "cancelled",
    content: "The Atlas meeting was cancelled on 2026-04-02.",
    predicate: "cancelled",
    objects: [],
    date: "2026-04-02",
    eventType: "meeting",
    direction: "updates",
    state: "cancelled",
  });
  const cancellation = deriveEventRelations({ left: cancelled, right: scheduled });
  assert.equal(cancellation.eventRelation, "cancels", JSON.stringify(cancellation));
  assert.equal(deriveEventRelations({ left: scheduled, right: cancelled }).eventRelation, "cancelled_by");

  const replacement = side({
    id: "replacement",
    content: "The new Atlas meeting replaces the old Atlas meeting.",
    predicate: "meeting",
    objects: ["old Atlas meeting"],
    eventType: "meeting",
  });
  assert.equal(deriveEventRelations({ left: replacement, right: scheduled }).eventRelation, "replaces");
  assert.equal(deriveEventRelations({ left: scheduled, right: replacement }).eventRelation, "replaced_by");
  const passiveReplacement = side({
    id: "passive-replacement",
    content: "The old Atlas meeting was replaced by the new Atlas meeting.",
    predicate: "meeting",
    objects: ["new Atlas meeting"],
    eventType: "meeting",
  });
  assert.equal(deriveEventRelations({ left: passiveReplacement, right: replacement }).eventRelation, "replaced_by");
});

test("alpha33 returns independent unknowns for ungrounded, retracted, or unrelated pairs", () => {
  const left = side({
    id: "left",
    content: "Mina repaired Orion.",
    predicate: "repaired",
    objects: ["Orion"],
    eventType: "repair",
  });
  const right = side({
    id: "right",
    content: "Tao launched Atlas.",
    predicate: "launched",
    objects: ["Atlas"],
    eventType: "launch",
  });
  assert.deepEqual(deriveEventRelations({ left, right }), {
    statementRelation: "unknown",
    eventRelation: "unknown",
    evidence: [],
    reasons: ["statement_relation_not_grounded", "event_relation_not_grounded"],
  });
  left.observation.retracted_at = "2026-04-05T00:00:00.000Z";
  const retracted = deriveEventRelations({ left, right });
  assert.equal(retracted.statementRelation, "unknown");
  assert.equal(retracted.eventRelation, "unknown");
  assert.deepEqual(retracted.evidence, []);
});

test("alpha33 retains same-source context anchors used by a derived relation", () => {
  const current = side({
    id: "context-current",
    content: "Then attended Atlas.",
    predicate: "attended",
    objects: ["Atlas"],
  });
  const prefix = "I planned on 2026-04-02. ";
  current.source.content = `${prefix}${current.source.content}`;
  current.observation.source_fragment = {
    start: prefix.length,
    end: current.source.content.length,
  };
  const previous = side({
    id: "context-previous",
    content: "I attended Atlas on 2026-04-02.",
    predicate: "attended",
    objects: ["Atlas"],
    date: "2026-04-02",
  });
  const result = deriveEventRelations({ left: current, right: previous });
  assert.equal(result.statementRelation, "supports");
  assert.ok(result.evidence.some((item) => item.code === "context_subject" && item.excerpt === "I"));
  assert.ok(result.evidence.some((item) => item.code === "context_time" && item.excerpt === "2026-04-02"));
});

test("alpha33 shadow audit persists provenance, avoids merging, and invalidates on source retraction", async () => {
  const content = "Mina launched Orion on 2026-04-02.";
  const semanticProvider = {
    name: "alpha33-semantic",
    chat: async () => JSON.stringify({ events: [{
      evidence: content,
      predicate: "launched",
      subject: "Mina",
      objects: ["Orion"],
      state: "completed",
      quantity: 1,
      time_text: "2026-04-02",
    }] }),
  };
  const nemos = new Nemos({
    storage: { type: "memory" },
    llm: { provider: "custom", name: "unused", chat: async () => JSON.stringify({ memories: [] }) },
    features: {
      doubleCheck: false,
      autoLinking: false,
      realWorldEvents: {
        mode: "shadow",
        semanticExtraction: { mode: "llm", provider: semanticProvider },
      },
    },
    worker: { manualWorker: true },
  });
  try {
    const user = nemos.forUser("alice");
    const first = await user.ingest(content, { skipAnalysis: true });
    await user.ingest(content, { skipAnalysis: true });
    const access = {
      tenantId: "default",
      userId: "alice",
      spaceId: first.archival.scope,
      visibilityKey: visibilityKey(first.archival, "alice"),
      viewer: { userId: "alice" },
      includeSensitive: true,
    };
    const before = nemos.realWorldEventShadow().diagnose(access);
    assert.equal(before.events.length, 2, "relations must not merge event projections");
    assert.equal(before.relations.length, 1);
    assert.equal(before.relations[0]?.statement_relation, "supports");
    assert.equal(before.relations[0]?.invalidated_at, null);
    assert.ok(before.relations[0]?.evidence.every((item) => item.source_id && item.excerpt));

    (nemos as unknown as {
      realWorldEvents: { retractSource(tenantId: string, userId: string, sourceMemoryId: string): void };
    }).realWorldEvents.retractSource("default", "alice", first.archival.id);
    const after = nemos.realWorldEventShadow().diagnose(access);
    assert.equal(after.relations.length, 1, "invalidated audits remain inspectable");
    assert.notEqual(after.relations[0]?.invalidated_at, null);
  } finally {
    await nemos.close();
  }
});

test("alpha33 sqlite shadow audit survives reopen and persists invalidation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nemos-alpha33-"));
  const path = join(dir, "memory.db");
  const content = "Mina launched Orion on 2026-04-02.";
  const config = {
    storage: { type: "sqlite" as const, path },
    llm: { provider: "custom" as const, name: "unused", chat: async () => JSON.stringify({ memories: [] }) },
    features: {
      doubleCheck: false,
      autoLinking: false,
      realWorldEvents: {
        mode: "shadow" as const,
        semanticExtraction: {
          mode: "llm" as const,
          provider: {
            name: "alpha33-sqlite",
            chat: async () => JSON.stringify({ events: [{
              evidence: content,
              predicate: "launched",
              subject: "Mina",
              objects: ["Orion"],
              state: "completed",
              quantity: 1,
              time_text: "2026-04-02",
            }] }),
          },
        },
      },
    },
    worker: { manualWorker: true },
  };
  let nemos: Nemos | null = new Nemos(config);
  try {
    const user = nemos.forUser("alice");
    const first = await user.ingest(content, { skipAnalysis: true });
    await user.ingest(content, { skipAnalysis: true });
    const access = {
      tenantId: "default",
      userId: "alice",
      spaceId: first.archival.scope,
      visibilityKey: visibilityKey(first.archival, "alice"),
      viewer: { userId: "alice" },
      includeSensitive: true,
    };
    await nemos.close();
    nemos = new Nemos(config);
    assert.equal(nemos.realWorldEventShadow().diagnose(access).relations.length, 1);
    (nemos as unknown as {
      realWorldEvents: { retractSource(tenantId: string, userId: string, sourceMemoryId: string): void };
    }).realWorldEvents.retractSource("default", "alice", first.archival.id);
    const invalidated = nemos.realWorldEventShadow().diagnose(access).relations[0];
    assert.ok(invalidated?.invalidated_at);
    await nemos.close();
    nemos = new Nemos(config);
    assert.ok(nemos.realWorldEventShadow().diagnose(access).relations[0]?.invalidated_at);
  } finally {
    if (nemos) await nemos.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

function side(options: {
  id: string;
  content: string;
  predicate: string;
  objects: string[];
  date?: string;
  eventType?: string;
  direction?: EventObservation["direction"];
  state?: string;
}): SemanticIdentityPairSide {
  const eventType = options.eventType ?? "meeting";
  const date = options.date;
  const subject = options.content.startsWith("I ") ? "I" : null;
  const subjectKey = subject ? "user:alice" : null;
  const predicateKey = canonicalPredicateKey(options.predicate)!;
  const time: RealWorldEvent["time"] = {
    start: date ? `${date}T00:00:00.000Z` : null,
    end: date ? `${date}T23:59:59.999Z` : null,
    precision: date ? "day" : "unknown",
    timezone: "UTC",
    ...(date ? { original_text: date } : {}),
    resolution: date ? "explicit" : "unknown",
    confidence: date ? 1 : 0,
  };
  const participants = subject
    ? [{ entity_id: subjectKey!, role: "actor", resolution: "resolved" as const }]
    : [];
  const event: RealWorldEvent = {
    id: options.id,
    tenant_id: "default",
    user_id: "alice",
    space_id: "global",
    visibility_key: "user:alice",
    event_type: eventType,
    status: "candidate",
    time,
    location_entity_id: null,
    participants,
    attributes: { occurrence_state: options.state ?? "completed", identity_anchor: "shared-anchor" },
    confidence: 0.8,
    revision: 1,
    event_seq_min: 1,
    event_seq_max: 1,
    schema_version: 1,
    vocabulary_version: 1,
    resolver_version: "test",
    created_at: "2026-04-04T00:00:00.000Z",
    updated_at: "2026-04-04T00:00:00.000Z",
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
    direction: options.direction ?? "supports",
    asserted_event_type: eventType,
    asserted_time: time,
    asserted_participants: participants,
    asserted_attributes: {
      occurrence_state: options.state ?? "completed",
      predicate: options.predicate,
      ...(subject ? { subject } : {}),
      objects: options.objects,
      quantity: 1,
      aliases: makeGroundingAliases({
        predicateSurface: options.predicate,
        predicateKey,
        subjectResolution: subject ? "explicit" : "unknown",
        subjectKey,
      }),
    },
    occurrence_ordinal: null,
    extractor: "alpha33-test",
    extractor_version: "alpha33-test",
    source_trust_tier: 2,
    idempotency_key: `key:${options.id}`,
    created_at: event.created_at,
    retracted_at: null,
  };
  return { event, observation, source: { content: options.content } };
}
