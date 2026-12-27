import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  Nemos,
  assessEventIdentity,
  extractEventCandidates,
  type LLMConfig,
  type Memory,
  type RealWorldEvent,
  type RealWorldObservationAccess,
} from "../../src/index.js";
import { visibilityKey } from "../../src/visibility.js";

type Backend = "memory" | "sqlite";

test("alpha29 extracts conservative bilingual occurrence candidates without a model", () => {
  const zh = archival(
    "zh",
    "我在2026年3月10日参加了项目会议。我计划2026年3月12日去医院。昨天我没有参加会议。我买了两次车票。",
  );
  const zhCandidates = extractEventCandidates(zh, "alice");
  assert.deepEqual(zhCandidates.map((item) => [item.eventType, item.occurrenceState]), [
    ["meeting", "completed"],
    ["medical_encounter", "planned"],
    ["meeting", "negated"],
    ["purchase", "completed"],
    ["purchase", "completed"],
  ]);
  assert.deepEqual(zhCandidates.slice(-2).map((item) => item.occurrenceOrdinal), [1, 2]);
  assert.ok(zhCandidates.every((item) => item.participants[0]?.entity_id === "user:alice"));

  const en = archival(
    "en",
    "I attended a meeting on 2026-03-10. I planned a clinic visit on 2026-03-12. I did not attend a meeting yesterday.",
  );
  assert.deepEqual(extractEventCandidates(en, "alice").map((item) => [
    item.eventType,
    item.occurrenceState,
  ]), [
    ["meeting", "completed"],
    ["medical_encounter", "planned"],
    ["meeting", "negated"],
  ]);
  assert.deepEqual(extractEventCandidates(archival("broad", "I attended a concert yesterday."), "alice"), []);
  assert.equal(
    extractEventCandidates(archival("invalid-date", "I attended a meeting on 2026-02-31."), "alice")[0]?.time.start,
    null,
  );
});

test("alpha29 identity decisions enforce time, state, type, and resolved subject constraints", () => {
  const base = event("left", "2026-03-10", "completed", "meeting", "user:alice");
  assert.equal(assessEventIdentity(base, event("same", "2026-03-10", "completed", "meeting", "user:alice")).decision, "same");
  assert.equal(assessEventIdentity(base, event("planned", "2026-03-10", "planned", "meeting", "user:alice")).decision, "possible");
  assert.equal(assessEventIdentity(base, event("unknown", null, "completed", "meeting", "user:alice")).decision, "possible");
  assert.equal(assessEventIdentity(
    base,
    { ...event("anchor-missing", "2026-03-10", "completed", "meeting", "user:alice"), attributes: {
      occurrence_state: "completed",
      identity_anchor: null,
    } },
  ).decision, "possible");
  assert.equal(assessEventIdentity(base, event("date", "2026-03-11", "completed", "meeting", "user:alice")).decision, "distinct");
  assert.equal(assessEventIdentity(base, event("type", "2026-03-10", "completed", "purchase", "user:alice")).decision, "distinct");
  assert.equal(assessEventIdentity(base, event("subject", "2026-03-10", "completed", "meeting", "user:bob")).decision, "distinct");
  assert.equal(assessEventIdentity(
    base,
    { ...event("object", "2026-03-10", "completed", "meeting", "user:alice"), attributes: {
      occurrence_state: "completed",
      identity_anchor: "anchor:different",
    } },
  ).decision, "possible");
  assert.equal(assessEventIdentity(
    { ...base, attributes: { occurrence_state: "completed", occurrence_ordinal: 1, source_write_event_id: "write-1" } },
    { ...base, id: "ordinal-2", attributes: { occurrence_state: "completed", occurrence_ordinal: 2, source_write_event_id: "write-1" } },
  ).decision, "distinct");
});

for (const backend of ["memory", "sqlite"] as const) {
  test(`${backend}: alpha29 persists candidates and same/possible/distinct provenance`, async () => {
    await withNemos(backend, async (nemos, counter) => {
      const user = nemos.forUser("identity-user");
      const first = await user.ingest("I attended the Atlas planning meeting on 2026-03-10.", { skipAnalysis: true });
      await user.ingest("I attended the Atlas planning meeting on 2026-03-10.", { skipAnalysis: true });
      await user.ingest("I planned the Atlas planning meeting on 2026-03-10.", { skipAnalysis: true });
      await user.ingest("I attended the Atlas planning meeting on 2026-03-11.", { skipAnalysis: true });
      await user.ingest("I did not attend a meeting on 2026-03-12.", { skipAnalysis: true });
      assert.equal(counter.calls, 0);

      const diagnostic = nemos.realWorldEventShadow().diagnose(accessFor("identity-user", first.archival));
      assert.equal(diagnostic.events.length, 4, "negation must remain an observation without inventing an event");
      const decisions = new Set(diagnostic.identity_assessments.map((item) => item.decision));
      assert.ok(decisions.has("same"));
      assert.ok(decisions.has("possible"));
      assert.ok(decisions.has("distinct"));
      assert.ok(diagnostic.identity_assessments.every((item) => item.reasons.length > 0));
      assert.ok(diagnostic.observations.some((item) => item.direction === "contradicts"));
      assert.ok(diagnostic.events.every((item) => item.status === "candidate"));
      const bounded = nemos.realWorldEventShadow().diagnose(
        accessFor("identity-user", first.archival),
        { limit: 1 },
      );
      assert.equal(bounded.events.length, 1);
      assert.ok(bounded.observations.length <= 5);
      assert.ok(bounded.memberships.length <= 5);
    });
  });

  test(`${backend}: alpha29 merge, split, and revert are reversible and CAS protected`, async () => {
    await withNemos(backend, async (nemos) => {
      const user = nemos.forUser("ops-user");
      const first = await user.ingest("I attended the Atlas planning meeting on 2026-04-02.", { skipAnalysis: true });
      await user.ingest("I attended the Atlas planning meeting on 2026-04-02.", { skipAnalysis: true });
      const access = accessFor("ops-user", first.archival);
      const audit = nemos.realWorldEventShadow();
      const initial = audit.diagnose(access);
      assert.equal(initial.events.length, 2);
      const eventIds = initial.events.map((item) => item.id);

      const merge = audit.merge(access, eventIds, {
        expectedRevisions: Object.fromEntries(initial.events.map((item) => [item.id, item.revision])),
        idempotencyKey: "merge-1",
        reason: "independent audit confirmed duplicate narratives",
      });
      assert.equal(merge.kind, "MERGE_EVENTS");
      assert.equal(audit.merge(access, eventIds, {
        expectedRevisions: Object.fromEntries(initial.events.map((item) => [item.id, item.revision])),
        idempotencyKey: "merge-1",
        reason: "independent audit confirmed duplicate narratives",
      }).id, merge.id);

      const mergedState = audit.diagnose(access);
      const merged = mergedState.events.find((item) => item.id.startsWith("rwe:merge:"));
      assert.ok(merged);
      assert.equal(mergedState.memberships.filter((item) => item.event_id === merged.id && item.valid_to_op === null).length, 2);
      const beforeConflict = projectionSnapshot(mergedState);
      assert.throws(() => nemos.raw().storage.applyRealWorldEventMutation(access, {
        operation: {
          ...merge,
          id: `${merge.id}:direct-stale`,
          idempotency_key: "direct-stale",
          kind: "REVERT_OPERATION",
          created_at: new Date().toISOString(),
        },
        expected_revisions: { [merged.id]: 0 },
        events: [],
        revisions: [],
        memberships: [],
      }), /revision conflict/);
      assert.throws(() => audit.merge(access, eventIds, {
        expectedRevisions: Object.fromEntries(eventIds.map((id) => [id, 1])),
        idempotencyKey: "stale-merge",
        reason: "stale revision must not commit",
      }), /revision conflict/);
      assert.deepEqual(projectionSnapshot(audit.diagnose(access)), beforeConflict);

      const activeMemberships = mergedState.memberships
        .filter((item) => item.event_id === merged.id && item.valid_to_op === null);
      const split = audit.split(access, merged.id, activeMemberships.map((item) => [item.observation_id]), {
        expectedRevision: merged.revision,
        idempotencyKey: "split-1",
        reason: "audit separated two occurrences",
      });
      assert.equal(split.kind, "SPLIT_EVENT");
      const splitState = audit.diagnose(access);
      const splitEvents = splitState.events.filter((item) => item.id.startsWith("rwe:split:"));
      assert.equal(splitEvents.length, 2);

      const expectedRevisions = Object.fromEntries(
        splitState.events
          .filter((item) => item.id === merged.id || item.id.startsWith("rwe:split:"))
          .map((item) => [item.id, item.revision]),
      );
      const revert = audit.revert(access, split.id, {
        expectedRevisions,
        idempotencyKey: "revert-split-1",
        reason: "audit restored pre-split membership",
      });
      assert.equal(revert.kind, "REVERT_OPERATION");
      assert.equal(audit.revert(access, split.id, {
        expectedRevisions,
        idempotencyKey: "revert-split-1",
        reason: "audit restored pre-split membership",
      }).id, revert.id);
      const reverted = audit.diagnose(access);
      const restoredMerged = reverted.events.find((item) => item.id === merged.id);
      assert.equal(restoredMerged?.status, "candidate");
      assert.equal(reverted.memberships.filter((item) => item.event_id === merged.id && item.valid_to_op === null).length, 2);
      assert.ok(reverted.events.filter((item) => item.id.startsWith("rwe:split:")).every((item) => item.status === "superseded"));
    });
  });

  test(`${backend}: alpha29 diagnostics and operations stay inside the authorized partition`, async () => {
    await withNemos(backend, async (nemos) => {
      const user = nemos.forUser("partition-user");
      const first = await user.ingest("I attended a meeting on 2026-05-01.", {
        skipAnalysis: true,
        scope: "project:a",
        visibility: { owner: { kind: "agent", id: "agent-a" } },
      });
      await user.ingest("I attended a meeting on 2026-05-01.", {
        skipAnalysis: true,
        scope: "project:b",
        visibility: { owner: { kind: "agent", id: "agent-b" } },
      });
      const authorized = accessFor("partition-user", first.archival, {
        userId: "partition-user",
        agentId: "agent-a",
      });
      const audit = nemos.realWorldEventShadow();
      assert.equal(audit.diagnose(authorized).events.length, 1);
      assert.equal(audit.diagnose({
        ...authorized,
        viewer: { userId: "partition-user", agentId: "agent-b" },
      }).events.length, 0);
      assert.equal(audit.diagnose({ ...authorized, spaceId: "project:b" }).events.length, 0);
    });
  });

  test(`${backend}: alpha29 source retraction closes memberships and projections`, async () => {
    await withNemos(backend, async (nemos) => {
      const user = nemos.forUser("retract-user");
      const result = await user.ingest("I completed a workshop on 2026-06-01.", { skipAnalysis: true });
      const access = accessFor("retract-user", result.archival);
      const before = nemos.realWorldEventShadow().diagnose(access);
      assert.equal(before.events.length, 1);
      nemos.raw().storage.retractRealWorldObservationsBySource(
        "default", "retract-user", result.archival.id, new Date().toISOString(), "test-retract",
      );
      const after = nemos.realWorldEventShadow().diagnose(access);
      assert.equal(after.events[0]?.status, "retracted");
      assert.equal(after.memberships.filter((item) => item.valid_to_op === null).length, 0);
      assert.ok(after.observations.every((item) => item.retracted_at !== null));
    });
  });

  test(`${backend}: alpha29 revert cannot revive retracted or unauthorized sources`, async () => {
    await withNemos(backend, async (nemos) => {
      const user = nemos.forUser("revert-guard-user");
      const first = await user.ingest("I attended the Atlas planning meeting on 2026-06-10.", { skipAnalysis: true });
      await user.ingest("I attended the Atlas planning meeting on 2026-06-10.", { skipAnalysis: true });
      const access = accessFor("revert-guard-user", first.archival);
      const audit = nemos.realWorldEventShadow();
      const initial = audit.diagnose(access);
      const merge = audit.merge(access, initial.events.map((item) => item.id), {
        expectedRevisions: Object.fromEntries(initial.events.map((item) => [item.id, item.revision])),
        idempotencyKey: "guarded-merge",
        reason: "prepare revert guard",
      });
      nemos.raw().storage.retractRealWorldObservationsBySource(
        "default",
        "revert-guard-user",
        first.archival.id,
        new Date().toISOString(),
        "guard-test",
      );
      const afterRetraction = audit.diagnose(access);
      const revisions = Object.fromEntries(afterRetraction.events.map((item) => [item.id, item.revision]));
      const stable = projectionSnapshot(afterRetraction);
      assert.throws(() => audit.revert(access, merge.id, {
        expectedRevisions: revisions,
        idempotencyKey: "forbidden-revert",
        reason: "must not revive retracted source",
      }), /cannot revive retracted or inaccessible source/);
      assert.deepEqual(projectionSnapshot(audit.diagnose(access)), stable);
      assert.throws(() => audit.revert({
        ...access,
        viewer: { userId: "different-user" },
      }, merge.id, {
        expectedRevisions: revisions,
        idempotencyKey: "unauthorized-revert",
        reason: "must not bypass current permissions",
      }), /access denied or missing/);
    });
  });
}

test("sqlite: alpha29 projection, provenance, and idempotency survive reopen", async () => {
  const dir = await mkdtemp(join(tmpdir(), "nemos-rwe-alpha29-reopen-"));
  const path = join(dir, "memory.db");
  try {
    const firstProcess = makeNemos("sqlite", path, { calls: 0 });
    const user = firstProcess.forUser("reopen-user");
    const first = await user.ingest("I attended the Atlas planning meeting on 2026-07-01.", { skipAnalysis: true });
    await user.ingest("I attended the Atlas planning meeting on 2026-07-01.", { skipAnalysis: true });
    const access = accessFor("reopen-user", first.archival);
    const initial = firstProcess.realWorldEventShadow().diagnose(access);
    const merge = firstProcess.realWorldEventShadow().merge(access, initial.events.map((item) => item.id), {
      expectedRevisions: Object.fromEntries(initial.events.map((item) => [item.id, item.revision])),
      idempotencyKey: "persistent-merge",
      reason: "persistent audit merge",
    });
    const expected = projectionSnapshot(firstProcess.realWorldEventShadow().diagnose(access));
    await firstProcess.close();

    const secondProcess = makeNemos("sqlite", path, { calls: 0 });
    try {
      const reopened = secondProcess.realWorldEventShadow().diagnose(access);
      assert.deepEqual(projectionSnapshot(reopened), expected);
      assert.equal(secondProcess.realWorldEventShadow().merge(access, initial.events.map((item) => item.id), {
        expectedRevisions: Object.fromEntries(initial.events.map((item) => [item.id, item.revision])),
        idempotencyKey: "persistent-merge",
        reason: "persistent audit merge",
      }).id, merge.id);
    } finally {
      await secondProcess.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

function archival(id: string, content: string): Memory {
  return {
    id: `arch_${id}`,
    layer: "archival",
    type: "conversation",
    content,
    scope: "global",
    source: { authoritative: true, origin: "user", chain_depth: 0 },
    arousal: { value: 0, signal_sources: [] },
    surprise: { value: 0, basis: "test" },
    ownership: { owner: "user", confidence: 1 },
    created_at: "2026-03-15T12:00:00.000Z",
    last_accessed: "2026-03-15T12:00:00.000Z",
    access_count: 0,
    stability: 1,
    schema_version: "0.7",
  };
}

function event(
  id: string,
  date: string | null,
  state: string,
  type: string,
  subject: string,
): RealWorldEvent {
  const time = date ? {
    start: `${date}T00:00:00`,
    end: `${date}T23:59:59`,
    precision: "day" as const,
    timezone: null,
    resolution: "explicit" as const,
    confidence: 1,
  } : {
    start: null,
    end: null,
    precision: "unknown" as const,
    timezone: null,
    resolution: "unknown" as const,
    confidence: 0,
  };
  return {
    id,
    tenant_id: "default",
    user_id: "alice",
    space_id: "global",
    visibility_key: "partition",
    event_type: type,
    status: "candidate",
    time,
    location_entity_id: null,
    participants: [{ entity_id: subject, role: "actor", resolution: "resolved" }],
    attributes: { occurrence_state: state, identity_anchor: "anchor:shared" },
    confidence: 0.8,
    revision: 1,
    event_seq_min: 1,
    event_seq_max: 1,
    schema_version: 1,
    vocabulary_version: 1,
    resolver_version: "test",
    created_at: "2026-03-15T12:00:00.000Z",
    updated_at: "2026-03-15T12:00:00.000Z",
  };
}

async function withNemos(
  backend: Backend,
  run: (nemos: Nemos, counter: { calls: number }) => Promise<void>,
): Promise<void> {
  const dir = backend === "sqlite" ? await mkdtemp(join(tmpdir(), "nemos-rwe-alpha29-")) : null;
  const counter = { calls: 0 };
  const nemos = makeNemos(backend, dir ? join(dir, "memory.db") : null, counter);
  try {
    await run(nemos, counter);
  } finally {
    await nemos.close();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
}

function makeNemos(backend: Backend, path: string | null, counter: { calls: number }): Nemos {
  return new Nemos({
    storage: backend === "memory" ? { type: "memory" } : { type: "sqlite", path: path! },
    llm: noCallLlm(counter),
    features: {
      doubleCheck: false,
      autoLinking: false,
      realWorldEvents: { mode: "shadow" },
    },
    worker: { manualWorker: true },
  });
}

function noCallLlm(counter: { calls: number }): LLMConfig {
  return {
    provider: "custom",
    name: "must-not-run",
    chat: async () => {
      counter.calls += 1;
      throw new Error("model must not be called by alpha29 shadow extraction");
    },
  };
}

function accessFor(
  userId: string,
  memory: Memory,
  viewer: RealWorldObservationAccess["viewer"] = { userId },
): RealWorldObservationAccess {
  return {
    tenantId: "default",
    userId,
    spaceId: memory.scope,
    visibilityKey: visibilityKey(memory, userId),
    viewer,
    includeSensitive: true,
  };
}

function projectionSnapshot(value: ReturnType<ReturnType<Nemos["realWorldEventShadow"]>["diagnose"]>): unknown {
  return {
    events: value.events,
    memberships: value.memberships,
    assessments: value.identity_assessments,
    operations: value.operations,
  };
}
