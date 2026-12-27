import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  Nemos,
  SqliteStorage,
  extractSemanticEventCandidates,
  type LLMConfig,
  type Memory,
  type RealWorldObservationAccess,
} from "../../src/index.js";
import {
  GROUNDING_ALIAS_KEYS,
  groundEventObservation,
} from "../../src/real-world-event-grounding.js";
import type { EventObservation, SemanticEventCandidate } from "../../src/types.js";
import { visibilityKey } from "../../src/visibility.js";

test("alpha30 local extraction supports open bilingual predicates with exact evidence", async () => {
  const memory = archival(
    "open",
    "Alice repaired the payment service yesterday. 小王修复了支付故障。",
  );
  memory.event_at = "2026-03-15T12:00:00.000Z";
  const result = await extractSemanticEventCandidates(memory, contextFor(memory, "alice", "tenant-a"));
  const repaired = result.candidates.find((item) => item.evidence.startsWith("Alice"));
  const fixed = result.candidates.find((item) => item.evidence.startsWith("小王"));
  assert.ok(repaired);
  assert.ok(fixed);
  assert.equal(memory.content.slice(repaired.fragment.start, repaired.fragment.end), repaired.evidence);
  assert.equal(repaired.subject, "Alice");
  assert.deepEqual(repaired.objects, ["the payment service"]);
  assert.equal(repaired.predicate, "repair");
  assert.deepEqual(repaired.aliases[GROUNDING_ALIAS_KEYS.predicateSurface], ["repaired"]);
  assert.equal(repaired.time.start, "2026-03-14T00:00:00");
  assert.equal(repaired.time.resolution, "contextual");
  assert.equal(repaired.time.anchor_source, "event_at");
  assert.equal(repaired.time.anchor_time, memory.event_at);
  assert.equal(fixed.subject, "小王");
  assert.deepEqual(fixed.objects, ["支付故障"]);
  assert.equal(fixed.predicate, "repair");
  assert.deepEqual(fixed.aliases[GROUNDING_ALIAS_KEYS.predicateSurface], ["修复"]);
  assert.ok(result.diagnostics.every((item) => item.accepted));
});

test("alpha30 local extraction is conservative for stative text, time conflicts, negation, and quantity", async () => {
  const stativeMemory = archival("stative", "Alice is the project owner. 我觉得这个方案很好。");
  const stative = await extractSemanticEventCandidates(stativeMemory, contextFor(stativeMemory, "alice"));
  assert.deepEqual(stative.candidates, []);

  const groundedMemory = archival(
    "grounded",
    "I did not attend a meeting on 2026-03-10 and 2026-03-11. Alice repaired the service 3 times today.",
  );
  groundedMemory.event_at = "2026-03-15T12:00:00.000Z";
  const grounded = await extractSemanticEventCandidates(groundedMemory, contextFor(groundedMemory, "alice"));
  const negated = grounded.candidates.find((item) => item.occurrenceState === "negated");
  assert.ok(negated);
  assert.equal(negated.time.start, null, "conflicting explicit dates must degrade to unknown");
  assert.equal(negated.direction, "contradicts");
  const repairs = grounded.candidates.filter((item) => item.predicate === "repair");
  assert.deepEqual(repairs.map((item) => item.occurrenceOrdinal), [1, 2, 3]);
  assert.ok(repairs.every((item) => item.quantity === 3));
});

test("alpha31 structured provider adds only source-grounded events missing from local", async () => {
  const memory = archival("llm", "Mina launches Orion on 2026-03-10.");
  let calls = 0;
  const provider = {
    name: "injected-semantic-test",
    modelId: "test:semantic",
    chat: async () => {
      calls += 1;
      return JSON.stringify({ events: [
        {
          evidence: memory.content,
          start: 0,
          end: memory.content.length,
          predicate: "launches",
          subject: "Mina",
          objects: ["Orion"],
          state: "completed",
          quantity: 1,
          time_text: "2026-03-10",
        },
        {
          evidence: memory.content,
          predicate: "launches",
          subject: "Mina",
          objects: ["Fabricated Corp"],
          state: "completed",
        },
        {
          evidence: memory.content,
          predicate: "launches",
          subject: "Nobody",
          objects: ["Orion"],
          state: "completed",
        },
        {
          evidence: memory.content,
          predicate: "launches",
          subject: "Mina",
          objects: ["Orion"],
          state: "completed",
          quantity: 2,
        },
        {
          evidence: memory.content,
          predicate: "launches",
          subject: "Mina",
          objects: ["Orion"],
          state: "completed",
          time_text: "yesterday",
        },
      ] });
    },
  };
  const result = await extractSemanticEventCandidates(
    memory,
    contextFor(memory, "alice"),
    { provider },
  );
  assert.equal(calls, 1);
  assert.equal(result.candidates.filter((item) => item.extractionChannel === "llm").length, 1);
  assert.equal(result.candidates[0]?.predicate, "launch");
  assert.deepEqual(result.candidates[0]?.aliases[GROUNDING_ALIAS_KEYS.predicateSurface], ["launches"]);
  assert.ok(result.diagnostics.some((item) => item.codes.includes("object_not_grounded")));
  assert.ok(result.diagnostics.some((item) => item.codes.includes("subject_not_grounded")));
  assert.ok(result.diagnostics.some((item) => item.codes.includes("quantity_not_grounded")));
  assert.ok(result.diagnostics.some((item) => item.codes.includes("time_not_grounded")));
});

test("alpha31 provider failure is isolated and retains complete local candidates", async () => {
  const memory = archival("failure", "Alice repaired the service. I attended a meeting on 2026-03-10.");
  const result = await extractSemanticEventCandidates(
    memory,
    contextFor(memory, "alice"),
    { provider: { name: "fail", chat: async () => { throw new Error("offline"); } } },
  );
  assert.equal(result.candidates.length, 2);
  assert.ok(result.candidates.some((item) => item.predicate === "repair"));
  assert.ok(result.candidates.some((item) => item.eventType === "meeting"));
  assert.ok(result.diagnostics.some((item) => item.codes.includes("channel_failure")));
  assert.equal(memory.content, "Alice repaired the service. I attended a meeting on 2026-03-10.");
});

test("alpha31 fuses LLM duplicates into local and rejects conflicting state", async () => {
  const memory = archival("fusion", "Alice repaired the service on 2026-03-10.");
  const provider = {
    name: "fusion",
    chat: async () => JSON.stringify({ events: [
      {
        evidence: memory.content,
        start: 999,
        end: 1000,
        predicate: "repaired",
        subject: "Alice",
        objects: ["the service"],
        state: "completed",
        quantity: 1,
        time_text: "2026-03-10",
      },
      {
        evidence: memory.content,
        predicate: "repaired",
        subject: "Alice",
        objects: ["the service"],
        state: "planned",
        quantity: 1,
        time_text: "2026-03-10",
      },
    ] }),
  };
  const result = await extractSemanticEventCandidates(memory, contextFor(memory, "alice"), { provider });
  assert.equal(result.candidates.length, 1);
  assert.equal(result.candidates[0]?.extractionChannel, "local");
  assert.ok(result.diagnostics.some((item) => item.codes.includes("duplicate_local_candidate")));
  assert.ok(result.diagnostics.some((item) => item.codes.includes("state_conflict")));
});

test("alpha31 requires a unique evidence quote and ignores model offsets", async () => {
  const quote = "Mina launches Orion";
  const memory = archival("quote", `${quote}. ${quote}.`);
  let systemPrompt = "";
  const result = await extractSemanticEventCandidates(memory, contextFor(memory, "alice"), {
    provider: {
      name: "quote",
      chat: async (system) => {
        systemPrompt = system;
        return JSON.stringify({ events: [{
          evidence: quote,
          start: 0,
          end: quote.length,
          predicate: "launches",
          subject: "Mina",
          objects: ["Orion"],
          state: "completed",
          quantity: 1,
          time_text: null,
        }] });
      },
    },
  });
  assert.deepEqual(result.candidates, []);
  assert.ok(result.diagnostics.some((item) => item.codes.includes("evidence_not_unique")));
  assert.equal(systemPrompt.includes('"start"'), false);
  assert.equal(systemPrompt.includes('"end"'), false);
  assert.ok(systemPrompt.length < 600);
});

test("alpha30 never treats created_at as event time and requires a matching authorized partition", async () => {
  const memory = archival("anchor", "Alice repaired the service yesterday.");
  const result = await extractSemanticEventCandidates(memory, contextFor(memory, "alice"));
  assert.equal(result.candidates[0]?.time.start, null);
  assert.equal(result.candidates[0]?.time.anchor_source, undefined);

  await assert.rejects(() => extractSemanticEventCandidates(memory, {
    ...contextFor(memory, "alice"),
    spaceId: "project:other",
  }), /context does not match memory partition/);
  await assert.rejects(() => extractSemanticEventCandidates(memory, {
    ...contextFor(memory, "alice"),
    visibilityKey: "forged-partition",
  }), /context does not match memory partition/);
});

test("alpha30 preserves explicit month and year precision without inventing a day", async () => {
  const monthMemory = archival("month", "Alice repaired the service in 2026-04.");
  const month = await extractSemanticEventCandidates(monthMemory, contextFor(monthMemory, "alice"));
  assert.equal(month.candidates[0]?.time.precision, "month");
  assert.equal(month.candidates[0]?.time.start, "2026-04-01T00:00:00");
  assert.equal(month.candidates[0]?.time.original_text, "2026-04");

  const yearMemory = archival("year", "Alice repaired the service in 2025.");
  const year = await extractSemanticEventCandidates(yearMemory, contextFor(yearMemory, "alice"));
  assert.equal(year.candidates[0]?.time.precision, "year");
  assert.equal(year.candidates[0]?.time.start, "2025-01-01T00:00:00");
  assert.equal(year.candidates[0]?.time.original_text, "2025");
});

test("alpha30 blocks sensitive external calls by default and bounds provider timeouts", async () => {
  const sensitive = archival("sensitive", "Alice repaired the private service today.");
  sensitive.sensitive = true;
  sensitive.event_at = "2026-03-15T12:00:00.000Z";
  let calls = 0;
  const blocked = await extractSemanticEventCandidates(
    sensitive,
    contextFor(sensitive, "alice"),
    { provider: { name: "must-not-run", chat: async () => { calls += 1; return "{}"; } } },
  );
  assert.equal(calls, 0);
  assert.ok(blocked.candidates.some((item) => item.extractionChannel === "local"));
  assert.ok(blocked.diagnostics.some((item) => item.codes.includes("sensitive_external_blocked")));

  const ordinary = archival("timeout", "Alice repaired the service today.");
  ordinary.event_at = "2026-03-15T12:00:00.000Z";
  let aborted = false;
  const started = Date.now();
  const timedOut = await extractSemanticEventCandidates(
    ordinary,
    contextFor(ordinary, "alice"),
    { provider: {
      name: "never",
      chat: (_system, _user, options) => new Promise((_resolve, reject) => {
        options?.signal?.addEventListener("abort", () => {
          aborted = true;
          reject(new Error("aborted"));
        }, { once: true });
      }),
    }, timeoutMs: 100 },
  );
  assert.ok(Date.now() - started < 1000);
  assert.equal(aborted, true);
  assert.ok(timedOut.diagnostics.some((item) => item.codes.includes("channel_failure")));
});

test("alpha30 shadow defaults local, calls LLM only by opt-in, and persists diagnostics", async () => {
  const dir = await mkdtemp(join(tmpdir(), "nemos-alpha30-"));
  const path = join(dir, "memory.db");
  let configuredCalls = 0;
  const llm = noAnalysisLlm(() => { configuredCalls += 1; }, (text) => ({ events: [{
    evidence: text,
    start: 0,
    end: text.length,
    predicate: "launches",
    subject: "Mina",
    objects: ["Orion"],
    state: "completed",
    quantity: 1,
    time_text: "2026-03-10",
  }] }));
  try {
    const local = new Nemos({
      storage: { type: "sqlite", path },
      llm,
      features: { realWorldEvents: { mode: "shadow" }, doubleCheck: false, autoLinking: false },
      worker: { manualWorker: true },
    });
    const localWrite = await local.forUser("alice").ingest("Alice repaired the service yesterday.", { skipAnalysis: true });
    assert.equal(configuredCalls, 0);
    const localDiagnostic = local.realWorldEventShadow().diagnose(accessFor("alice", localWrite.archival));
    assert.ok(localDiagnostic.events.some((item) => item.event_type === "task_execution"));
    assert.ok(localDiagnostic.semantic_extractions.some((item) => item.accepted));
    await local.close();

    const reopened = new SqliteStorage(path);
    try {
      const persisted = reopened.listRealWorldObservations(accessFor("alice", localWrite.archival));
      assert.ok(persisted.some((item) => item.asserted_attributes.extraction_channel === "local"));
      assert.ok(persisted.some((item) => Array.isArray(item.asserted_attributes.semantic_extraction_diagnostics)));
    } finally {
      reopened.close();
    }

    const llmPath = join(dir, "llm.db");
    const optedIn = new Nemos({
      storage: { type: "sqlite", path: llmPath },
      llm,
      features: {
        realWorldEvents: { mode: "shadow", semanticExtraction: { mode: "llm" } },
        doubleCheck: false,
        autoLinking: false,
      },
      worker: { manualWorker: true },
    });
    const llmWrite = await optedIn.forUser("alice").ingest("Mina launches Orion on 2026-03-10.", { skipAnalysis: true });
    assert.equal(configuredCalls, 1);
    const llmDiagnostic = optedIn.realWorldEventShadow().diagnose(accessFor("alice", llmWrite.archival));
    assert.ok(llmDiagnostic.observations.some((item) => item.extractor === "nemos-structured-semantic-event-candidate"));
    await optedIn.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("alpha30 entity normalization is partition scoped and pronoun identity stays conservative", async () => {
  const memoryA = archival("a", "Alice repaired the service yesterday.", "project:a");
  const a = await extractSemanticEventCandidates(
    memoryA,
    contextFor(memoryA, "owner"),
  );
  const memoryB = archival("b", "Alice repaired the service yesterday.", "project:b");
  const b = await extractSemanticEventCandidates(
    memoryB,
    contextFor(memoryB, "owner"),
  );
  assert.notEqual(a.candidates[0]?.participants[0]?.entity_id, b.candidates[0]?.participants[0]?.entity_id);
  const ambiguousMemory = archival("ambiguous", "She repaired the service yesterday.");
  const ambiguous = await extractSemanticEventCandidates(
    ambiguousMemory,
    contextFor(ambiguousMemory, "owner"),
  );
  assert.equal(ambiguous.candidates[0]?.participants[0]?.resolution, "ambiguous");
  assert.equal(ambiguous.candidates[0]?.identityAnchor, null);
});

test("alpha32 distinguishes explicit, reliable implicit, and unknown subjects without guessing third parties", async () => {
  const memory = archival(
    "subjects",
    "我修复了支付故障。随后部署了更新。昨天修复了缓存故障。她修复了登录故障。",
  );
  memory.event_at = "2026-04-05T12:00:00.000Z";
  const result = await extractSemanticEventCandidates(memory, contextFor(memory, "alice"));
  const explicit = result.candidates.find((item) => item.evidence.startsWith("我修复"));
  const implicit = result.candidates.find((item) => item.evidence.startsWith("随后"));
  const unknown = result.candidates.find((item) => item.evidence.startsWith("昨天"));
  const thirdParty = result.candidates.find((item) => item.evidence.startsWith("她修复"));
  assert.ok(explicit);
  assert.ok(implicit);
  assert.ok(unknown);
  assert.ok(thirdParty);
  assert.deepEqual(explicit.aliases[GROUNDING_ALIAS_KEYS.subjectResolution], ["explicit"]);
  assert.equal(explicit.participants.find((item) => item.role === "actor")?.entity_id, "user:alice");
  assert.equal(implicit.subject, "");
  assert.deepEqual(implicit.aliases[GROUNDING_ALIAS_KEYS.subjectResolution], ["implicit"]);
  assert.equal(implicit.participants.find((item) => item.role === "actor")?.entity_id, "user:alice");
  assert.equal(unknown.subject, "");
  assert.deepEqual(unknown.aliases[GROUNDING_ALIAS_KEYS.subjectResolution], ["unknown"]);
  assert.equal(unknown.participants.some((item) => item.role === "actor"), false);
  assert.equal(unknown.identityAnchor, null);
  assert.equal(thirdParty.participants.find((item) => item.role === "actor")?.resolution, "ambiguous");
  assert.notEqual(thirdParty.participants.find((item) => item.role === "actor")?.entity_id, "user:alice");
});

test("alpha32 shared grounding preserves predicate surface and rejects cross-field tampering", async () => {
  const memory = archival("grounding", "Alice did not repair the service 2 times on 2026-04-02.");
  const result = await extractSemanticEventCandidates(memory, contextFor(memory, "alice"));
  const candidate = result.candidates[0];
  assert.ok(candidate);
  assert.equal(candidate.predicate, "repair");
  assert.equal(candidate.occurrenceState, "negated");
  const observation = observationFrom(candidate);
  const grounded = groundEventObservation(observation, candidate.evidence);
  assert.deepEqual(grounded, {
    subjectKey: candidate.participants.find((item) => item.role === "actor")?.entity_id,
    predicateKey: "repair",
    surface: "repair",
  });
  assert.equal(groundEventObservation({
    ...observation,
    asserted_attributes: { ...observation.asserted_attributes, predicate: "deploy" },
  }, candidate.evidence), null);
  assert.equal(groundEventObservation({
    ...observation,
    direction: "supports",
  }, candidate.evidence), null);
  assert.equal(groundEventObservation({
    ...observation,
    asserted_attributes: { ...observation.asserted_attributes, quantity: 3 },
  }, candidate.evidence), null);
  assert.equal(groundEventObservation({
    ...observation,
    asserted_time: { ...observation.asserted_time, original_text: "2026-04-03" },
  }, candidate.evidence), null);

  const unknownMemory = archival("grounding-unknown", "昨天修复了缓存故障。");
  unknownMemory.event_at = "2026-04-05T12:00:00.000Z";
  const unknown = (await extractSemanticEventCandidates(
    unknownMemory,
    contextFor(unknownMemory, "alice"),
  )).candidates[0];
  assert.ok(unknown);
  assert.deepEqual(groundEventObservation(observationFrom(unknown), unknown.evidence), {
    subjectKey: null,
    predicateKey: "repair",
    surface: "修复",
  });
});

test("alpha32 keeps grounded LLM events with unknown subjects and never keys ambiguous pronouns", async () => {
  const memory = archival("llm-unknown", "A restart occurred on 2026-04-02.");
  const result = await extractSemanticEventCandidates(memory, contextFor(memory, "alice"), {
    provider: {
      name: "unknown-subject",
      chat: async () => JSON.stringify({ events: [{
        evidence: memory.content,
        predicate: "occurred",
        subject: "",
        objects: [],
        state: "completed",
        quantity: 1,
        time_text: "2026-04-02",
      }] }),
    },
  });
  const unknown = result.candidates.find((item) => item.predicate === "occur");
  assert.ok(unknown);
  assert.equal(unknown.subject, "");
  assert.equal(unknown.participants.some((item) => item.role === "actor"), false);
  assert.deepEqual(groundEventObservation(observationFrom(unknown), unknown.evidence), {
    subjectKey: null,
    predicateKey: "occur",
    surface: "occurred",
  });

  const pronounMemory = archival("pronoun", "She repaired the service.");
  const pronoun = (await extractSemanticEventCandidates(
    pronounMemory,
    contextFor(pronounMemory, "alice"),
  )).candidates[0];
  assert.ok(pronoun);
  assert.equal(pronoun.participants.find((item) => item.role === "actor")?.resolution, "ambiguous");
  assert.equal(groundEventObservation(observationFrom(pronoun), pronoun.evidence)?.subjectKey, null);
});

function archival(id: string, content: string, scope = "global"): Memory {
  return {
    id: `archival:${id}`,
    layer: "archival",
    type: "raw",
    scope,
    content,
    source: { authoritative: true, kind: "user", origin: "test", chain_depth: 0 },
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

function observationFrom(candidate: SemanticEventCandidate): EventObservation {
  return {
    id: "observation:test",
    tenant_id: "default",
    user_id: "alice",
    space_id: "global",
    visibility_key: "user:alice",
    source_memory_id: "source:test",
    source_write_event_id: "write:test",
    source_fragment: candidate.fragment,
    direction: candidate.direction,
    asserted_event_type: candidate.eventType,
    asserted_time: candidate.time,
    asserted_participants: candidate.participants,
    asserted_attributes: {
      occurrence_state: candidate.occurrenceState,
      predicate: candidate.predicate,
      subject: candidate.subject,
      objects: candidate.objects,
      quantity: candidate.quantity,
      aliases: candidate.aliases,
    },
    occurrence_ordinal: candidate.occurrenceOrdinal,
    extractor: "alpha32-test",
    extractor_version: "0.7.5-alpha.32",
    source_trust_tier: 2,
    idempotency_key: "alpha32-test",
    created_at: "2026-04-05T12:00:00.000Z",
    retracted_at: null,
  };
}

function contextFor(memory: Memory, userId: string, tenantId = "default") {
  return {
    tenantId,
    userId,
    spaceId: memory.scope,
    visibilityKey: visibilityKey(memory, userId),
  };
}

function noAnalysisLlm(
  onCall: () => void,
  response: (text: string) => unknown,
): LLMConfig {
  return {
    provider: "custom",
    name: "alpha30-test",
    chat: async (_system, user) => {
      onCall();
      const parsed = JSON.parse(user) as { text: string };
      return JSON.stringify(response(parsed.text));
    },
  };
}

function accessFor(userId: string, memory: Memory): RealWorldObservationAccess {
  return {
    tenantId: "default",
    userId,
    spaceId: memory.scope,
    visibilityKey: visibilityKey(memory, userId),
    viewer: { userId },
    includeSensitive: true,
  };
}
