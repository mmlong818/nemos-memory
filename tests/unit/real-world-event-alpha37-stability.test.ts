import assert from "node:assert/strict";
import { test } from "node:test";
import { extractSemanticEventCandidates } from "../../src/real-world-event-alpha30.js";
import type { Memory } from "../../src/types.js";
import { visibilityKey } from "../../src/visibility.js";

function fixture(content: string, sensitive = false) {
  const memory = { content, sensitive, layer: "archival", scope: "global" } as Memory;
  const context = { tenantId: "test", userId: "replay", spaceId: memory.scope, visibilityKey: visibilityKey(memory, "replay") };
  return { memory, context };
}

function replay(content: string, events: Record<string, unknown>[]) {
  const { memory, context } = fixture(content);
  return extractSemanticEventCandidates(memory, context, {
    provider: { name: "fixture", chat: async () => JSON.stringify({ events }) },
  });
}

test("repeated source mentions keep distinct offsets; model offsets cannot disambiguate them", async () => {
  const line = "Mira polished brass";
  const result = await replay(`${line}. ${line}.`, [
    { evidence: line, predicate: "polished", subject: "Mira", start: 0, end: line.length },
  ]);
  assert.deepEqual(result.candidates.map(({ fragment }) => fragment.start), [0, line.length + 2]);
  assert.ok(result.diagnostics.some(({ channel, codes }) => channel === "llm" && codes.includes("evidence_not_unique")));
});

test("a single span may contain distinct predicates in the same event family", async () => {
  const evidence = "At noon, Mira emailed Dev and called Sam";
  const email = { evidence, predicate: "emailed", subject: "Mira", objects: ["Dev"] };
  const call = { evidence, predicate: "called", subject: "Mira", objects: ["Sam"] };
  const a = await replay(evidence, [email, call]);
  const b = await replay(evidence, [call, email]);
  assert.deepEqual(a.candidates, b.candidates);
  assert.deepEqual(a.candidates.map(({ predicate, objects }) => [predicate, objects]), [
    ["email", ["Dev"]], ["call", ["Sam"]],
  ]);
});

test("equivalent object arrays and quote formatting replay identically", async () => {
  const evidence = "At noon, Mira polished copper and brass";
  const first = { evidence, predicate: "polished", subject: "Mira", objects: ["brass", "copper", "brass"] };
  const second = { ...first, evidence: ` ${evidence}. `, predicate: " POLISHED ", subject: " Mira ", objects: ["copper", "brass"] };
  const a = await replay(evidence + ".", [first]);
  const b = await replay(evidence + ".", [second]);
  const combined = await replay(evidence + ".", [second, first]);
  const meaning = ({ evidence: _evidence, fragment: _fragment, ...candidate }: typeof a.candidates[number]) => candidate;
  assert.deepEqual(a.candidates.map(meaning), b.candidates.map(meaning));
  assert.deepEqual(b.candidates, combined.candidates);
  assert.equal(a.candidates[0]?.evidence, evidence);
  assert.equal(b.candidates[0]?.evidence, evidence + ".");
  assert.deepEqual(b.candidates[0]?.fragment, { start: 0, end: evidence.length + 1 });
  assert.equal(a.candidates.length, 1);
  assert.deepEqual(a.candidates[0]?.objects, ["copper", "brass"]);
});

test("competing object interpretations are retained without synthesizing a union", async () => {
  const evidence = "At noon, Mira polished copper and brass";
  const make = (objects: string[]) => ({ evidence, predicate: "polished", subject: "Mira", objects });
  const a = await replay(evidence, [make([]), make(["brass"]), make(["copper"])]);
  const b = await replay(evidence, [make(["copper"]), make([]), make(["brass"])]);
  assert.deepEqual(a.candidates, b.candidates);
  assert.deepEqual(a.candidates.map(({ objects }) => objects), [["brass"], ["copper"]]);
  assert.equal(a.diagnostics.filter(({ accepted, codes }) => accepted && codes.includes("candidate_ambiguity")).length, 2);
});

test("an omitted subject is replaced only by a complete grounded candidate", async () => {
  const evidence = "At noon, Mira polished brass";
  const base = { evidence, predicate: "polished", objects: ["brass"] };
  const a = await replay(evidence, [{ ...base, subject: "" }, { ...base, subject: "Mira" }]);
  assert.equal(a.candidates.length, 1);
  assert.equal(a.candidates[0]?.subject, "Mira");
  assert.equal(a.candidates[0]?.participants.find(({ role }) => role === "actor")?.resolution, "provisional");
});

test("a quote cannot turn a question into an assertion by dropping the question mark", async () => {
  const evidence = "Mira polished brass";
  const result = await replay(evidence + "?", [{ evidence, predicate: "polished", subject: "Mira" }]);
  assert.deepEqual(result.candidates, []);
});

test("ambiguous dates downgrade only the time; unsupported time claims still fail", async () => {
  const evidence = "Between 2026-03-04 and 2026-03-06, Mira polished brass";
  const raw = { evidence, predicate: "polished", subject: "Mira", objects: ["brass"] };
  const result = await replay(evidence, [
    { ...raw, time_text: "2026-03-04" },
    { ...raw, time_text: "brass" },
  ]);
  assert.equal(result.candidates.length, 1);
  assert.equal(result.candidates[0]?.time.start, null);
  assert.deepEqual(result.diagnostics.map(({ codes }) => codes[0]), ["time_unresolved", "time_not_grounded"]);

  const equivalent = "On 2026-03-04 (2026\u5e743\u67084\u65e5), Mira polished brass";
  const sameDay = await replay(equivalent, [{ ...raw, evidence: equivalent, time_text: "2026\u5e743\u67084\u65e5" }]);
  assert.equal(sameDay.candidates[0]?.time.start, "2026-03-04T00:00:00");
});

test("legacy and grounded counts do not produce two sets of ordinals", async () => {
  const evidence = "Mira called Dev 12 times";
  const raw = { evidence, predicate: "called", subject: "Mira", objects: ["Dev 12 times"], quantity: 12 };
  const result = await replay(evidence, [raw, raw]);
  assert.deepEqual(result.candidates.map(({ occurrenceOrdinal }) => occurrenceOrdinal), Array.from({ length: 12 }, (_, i) => i + 1));
  assert.equal(new Set(result.candidates.map(({ actionKey }) => actionKey)).size, 12);
});

test("a clipped quote cannot assert an action whose source prefix negates it", async () => {
  const evidence = "Mira did not polish brass";
  const result = await replay(evidence, [
    { evidence: "polish brass", predicate: "polish", subject: "", objects: ["brass"] },
    { evidence, predicate: "polish", subject: "Mira", objects: ["brass"], state: "negated" },
  ]);
  assert.deepEqual(result.candidates.map(({ occurrenceState }) => occurrenceState), ["negated"]);
  assert.ok(result.diagnostics.some(({ codes }) => codes.includes("state_not_in_quote")));
});

test("a failed provider replays the local fallback without retry or leaked provider details", async () => {
  const { memory, context } = fixture("Mira polished brass.");
  const local = await extractSemanticEventCandidates(memory, context);
  let calls = 0;
  let request: [string, string] | undefined;
  const failed = await extractSemanticEventCandidates(memory, context, {
    provider: {
      name: "fixture",
      async chat(system, user) {
        calls++;
        request = [system, user];
        throw new Error("synthetic-provider-sensitive-detail");
      },
    },
  });
  assert.equal(calls, 1);
  assert.match(request?.[0] ?? "", /unique exact quote/);
  assert.equal(request?.[1], JSON.stringify({ text: memory.content }));
  assert.deepEqual(failed.candidates, local.candidates);
  assert.deepEqual(failed.diagnostics.at(-1)?.codes, ["channel_failure"]);
  assert.ok(!JSON.stringify(failed).includes("synthetic-provider-sensitive-detail"));

  const sensitive = fixture(memory.content, true);
  const blocked = await extractSemanticEventCandidates(sensitive.memory, sensitive.context, {
    provider: { name: "fixture", chat: async () => { calls++; return '{"events":[]}'; } },
  });
  assert.equal(calls, 1);
  assert.deepEqual(blocked.diagnostics.at(-1)?.codes, ["sensitive_external_blocked"]);
});

test("malformed model rows keep their source diagnostic indexes", async () => {
  const evidence = "At noon, Mira polished brass";
  const { memory, context } = fixture(evidence);
  const result = await extractSemanticEventCandidates(memory, context, {
    provider: {
      name: "fixture",
      chat: async () => JSON.stringify({ events: [null, { evidence, subject: "Mira", predicate: "polished" }] }),
    },
  });
  assert.deepEqual(result.diagnostics.map(({ candidate_index, codes }) => [candidate_index, codes[0]]), [
    [0, "candidate_invalid"], [1, "accepted"],
  ]);
});
