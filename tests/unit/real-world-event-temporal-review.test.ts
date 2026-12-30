import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { Nemos } from "../../src/nemos.js";
import { trustedAccessForMemory } from "../../src/real-world-event-alpha29.js";
import {
  extractSemanticEventCandidates, extractTemporalShadowEventCandidates, type TemporalShadowExtractionOptions,
} from "../../src/real-world-event-alpha30.js";
import { RealWorldEventShadowObserver } from "../../src/real-world-events.js";
import { makeShadowStateReviewer } from "../../src/real-world-event-state-review.js";
import type { Memory, NemosConfig } from "../../src/types.js";
import { visibilityKey } from "../../src/visibility.js";

function fixture(content: string, fields: Partial<Memory> = {}) {
  const memory = { content, layer: "archival", scope: "global", ...fields } as Memory;
  return { memory, context: { tenantId: "synthetic", userId: "reader", spaceId: "global", visibilityKey: visibilityKey(memory, "reader") } };
}

function row(evidence: string, options: Record<string, unknown> = {}) {
  return { evidence, predicate: "polished", subject: "Mira", objects: ["brass"], ...options };
}

async function extract(
  content: string, rows: unknown[], fields: Partial<Memory> = {}, options: TemporalShadowExtractionOptions = {},
) {
  const { memory, context } = fixture(content, fields);
  return extractTemporalShadowEventCandidates(memory, context, {
    provider: { name: "synthetic", chat: async () => JSON.stringify({ events: rows }) }, ...options,
  });
}

test("explicit offset preserves the exact quote, clock precision and UTC instant", async () => {
  const evidence = "At 2026-07-14T10:15:20+08:00, Mira polished brass";
  const prefix = "\u{1f4cd} ";
  const result = await extract(prefix + evidence + ".", [row(evidence, { time_text: "2026-07-14T10:15:20+08:00" })]);
  const event = result.candidates[0];
  assert.ok(event);
  assert.deepEqual(event.fragment, { start: prefix.length, end: prefix.length + evidence.length });
  assert.equal(event.time.start, "2026-07-14T02:15:20Z");
  assert.equal(event.time.end, "2026-07-14T02:15:21Z");
  assert.equal(event.time.timezone, "+08:00");
  assert.equal(event.time.original_text, "2026-07-14T10:15:20+08:00");
  assert.ok(result.diagnostics.some(({ codes }) => codes.includes("time_explicit_grounded")));
});

test("relative time uses an explicit civil anchor; missing anchors never use creation time", async () => {
  const evidence = "\u6628\u5929\uff0c\u5468\u5b81\u4fee\u590d\u4e86\u9600\u95e8";
  const proposal = row(evidence, { subject: "\u5468\u5b81", predicate: "\u4fee\u590d", objects: ["\u9600\u95e8"], time_text: "\u6628\u5929" });
  const anchor = "2026-07-14T00:15:00+08:00";
  const resolved = await extract(evidence, [proposal], { event_at: anchor });
  const time = resolved.candidates.find((candidate) => candidate.extractionChannel === "llm")?.time;
  assert.equal(time?.start, "2026-07-12T16:00:00Z");
  assert.equal(time?.end, "2026-07-13T16:00:00Z");
  assert.equal(time?.anchor_time, anchor);
  assert.equal(time?.anchor_source, "event_at");
  const unknown = await extract(evidence, [proposal], { created_at: anchor });
  assert.equal(unknown.candidates.find((candidate) => candidate.extractionChannel === "llm")?.time.start, null);
  assert.ok(unknown.diagnostics.some(({ codes }) => codes.includes("time_unresolved_anchor_or_literal")));
  const relative = "Three days ago, Mira polished brass";
  const proposalInWords = row(relative, { time_text: "Three days ago" });
  const inWords = await extract(relative, [proposalInWords], { event_at: anchor });
  const numeric = "3 days ago, Mira polished brass";
  const earlier = await extract(numeric, [row(numeric, { time_text: "3 days ago" })], { event_at: anchor });
  assert.equal(earlier.candidates[0]?.time.start, "2026-07-10T16:00:00Z");
  const wordTime = inWords.candidates.find(({ extractionChannel }) => extractionChannel === "llm")?.time;
  assert.equal(wordTime?.original_text, "Three days ago");
  assert.deepEqual(wordTime, { ...earlier.candidates[0]!.time, original_text: "Three days ago" });
  const noAnchor = await extract(relative, [proposalInWords], { created_at: anchor });
  assert.equal(noAnchor.candidates.find(({ extractionChannel }) => extractionChannel === "llm")?.time.start, null);
  const mismatch = await extract(relative, [row(relative, { time_text: "Four days ago" })], { event_at: anchor });
  assert.ok(mismatch.diagnostics.some(({ channel, codes }) => channel === "llm" && codes.includes("time_not_grounded")));
  assert.ok(mismatch.candidates.every(({ extractionChannel }) => extractionChannel !== "llm"));
  const legacy = fixture(relative, { event_at: anchor });
  const legacyResult = await extractSemanticEventCandidates(legacy.memory, legacy.context, {
    provider: { name: "synthetic", chat: async () => JSON.stringify({ events: [proposalInWords] }) },
  });
  assert.ok(legacyResult.diagnostics.some(({ channel, codes }) => channel === "llm" && codes.includes("time_not_grounded")));
  assert.ok(legacyResult.candidates.every(({ extractionChannel }) => extractionChannel !== "llm"));
});

test("grounded range has an exclusive end, alternatives do not become an invented date", async () => {
  const span = "Between 2026-07-14 and 2026-07-16, Mira polished brass";
  const ranged = await extract(span, [row(span, { time_text: "2026-07-14 and 2026-07-16" })]);
  assert.equal(ranged.candidates[0]?.time.start, "2026-07-14T00:00:00");
  assert.equal(ranged.candidates[0]?.time.end, "2026-07-17T00:00:00");
  assert.ok(ranged.diagnostics.some(({ codes }) => codes.includes("time_range_grounded")));

  const alternative = "On 2026-07-14 or 2026-07-16, Mira polished brass";
  const undecided = await extract(alternative, [row(alternative, { time_text: "2026-07-14" })]);
  assert.equal(undecided.candidates[0]?.time.start, null);
  assert.ok(undecided.diagnostics.some(({ codes }) => codes.includes("time_ambiguous")));
  const adjoining = "At noon, Mira polished brass; on 2026-07-16 Dev sanded oak";
  const cross = await extract(adjoining, [row(adjoining, { time_text: "2026-07-16" })]);
  assert.ok(cross.diagnostics.some(({ channel, codes }) => channel === "llm" && codes.includes("time_not_grounded")));
  const sharedSubject = "At noon, Mira polished brass and sanded oak on 2026-07-16";
  const two = await extract(sharedSubject, [
    row(sharedSubject, { time_text: "2026-07-16" }),
    row(sharedSubject, { objects: ["oak"] }),
  ]);
  assert.ok(two.diagnostics.some(({ channel, codes }) => channel === "llm" && codes.includes("time_not_grounded")));
  assert.ok(two.diagnostics.some(({ channel, codes }) => channel === "llm" && codes.includes("object_not_grounded")));
});

test("unsupported timezone and fractional clock never silently become unzoned facts", async () => {
  for (const literal of ["2026-07-14T10:15:20+99", "2026-07-14T10:15:20.123Z", "2026-07-14 10:15 CST"]) {
    const evidence = `At ${literal}, Mira polished brass`;
    const result = await extract(evidence, [row(evidence, { time_text: literal })]);
    assert.equal(result.candidates[0]?.time.start, null);
    assert.ok(result.diagnostics.some(({ codes }) => codes.includes("time_unresolved_anchor_or_literal")), literal);
  }
});

test("hard original state cannot be replaced by the proposal or reviewer", async () => {
  const evidence = "At noon, Mira did not polish brass";
  const proposal = row(evidence, { predicate: "polish", state: "completed" });
  const unavailable = await extract(evidence, [proposal]);
  assert.deepEqual(unavailable.candidates, []);
  assert.ok(unavailable.diagnostics.some(({ codes }) => codes.includes("state_review_unavailable")));
  const disagreed = await extract(evidence, [proposal], {}, {
    reviewState: async () => ({ state: "completed", cue: "polish" }),
  });
  assert.deepEqual(disagreed.candidates, []);
  assert.ok(disagreed.diagnostics.some(({ codes }) => codes.includes("state_review_disagrees_with_source")));
  const grounded = await extract(evidence, [proposal], {}, {
    reviewState: async (request) => {
      assert.equal(request.evidence.slice(request.predicateOffset, request.predicateOffset + request.predicate.length), "polish");
      return { state: "negated", cue: "did not" };
    },
  });
  assert.deepEqual(grounded.candidates.map(({ occurrenceState, direction }) => [occurrenceState, direction]), [["negated", "contradicts"]]);
  assert.ok(grounded.diagnostics.some(({ codes }) => [
    "state_source_negated", "state_proposal_completed", "state_review_confirms_source",
  ].every((code) => codes.includes(code))));
});

test("completed, planned, cancelled and conditional assertions remain distinct", async () => {
  const english = "At noon, Mira will polish brass";
  const chinese = "\u8bb0\u5f55\uff1a\u5468\u5b81\u53d6\u6d88\u4e86\u5de1\u68c0";
  const japanese = "\u6628\u65e5\u3001\u30df\u30e9\u306f\u88c5\u7f6e\u3092\u70b9\u691c\u3057\u305f";
  const conditional = "Only if the key arrived, Mira polished brass";
  let reviews = 0;
  const options = { reviewState: async () => { reviews++; return {}; } };
  const planned = await extract(english, [row(english, { predicate: "polish", state: "planned" })], {}, options);
  const cancelled = await extract(chinese, [{
    evidence: chinese, subject: "\u5468\u5b81", predicate: "\u53d6\u6d88", objects: ["\u5de1\u68c0"], state: "cancelled",
  }], {}, options);
  const complete = await extract(japanese, [{
    evidence: japanese, subject: "\u30df\u30e9", predicate: "\u70b9\u691c\u3057\u305f", state: "completed",
  }], {}, options);
  const blocked = await extract(conditional, [row("Mira polished brass")], {}, options);
  assert.ok(planned.candidates.some(({ occurrenceState }) => occurrenceState === "planned"));
  assert.ok(cancelled.candidates.some(({ occurrenceState }) => occurrenceState === "cancelled"));
  assert.ok(complete.candidates.some(({ occurrenceState }) => occurrenceState === "completed"));
  assert.deepEqual(blocked.candidates, []);
  assert.equal(reviews, 0);
});

test("category mentions and genuinely repeated action surfaces do not become asserted facts", async () => {
  const bare = "A workshop for the design team.";
  assert.deepEqual((await extract(bare, [])).candidates, []);
  const repeated = "At noon, Mira polished brass, polished copper";
  const combined = await extract(repeated, [row(repeated, { objects: [] })]);
  assert.ok(combined.diagnostics.some(({ channel, codes }) => channel === "llm" && codes.includes("predicate_not_unique_in_scope")));
});

test("conflict review has a deterministic per-source budget across provider permutations", async () => {
  const rows = ["noon", "dusk", "dawn"].map((when) => row(`At ${when}, Mira did not polish brass`, {
    predicate: "polish", state: "completed",
  }));
  const content = rows.map(({ evidence }) => evidence).join("; ");
  let calls = 0;
  const options = { reviewState: async () => { calls++; return { state: "negated", cue: "did not" }; } };
  const forward = await extract(content, rows, {}, options);
  assert.equal(calls, 2);
  assert.ok(forward.diagnostics.some(({ codes }) => codes.includes("state_review_budget_exhausted")));
  const backward = await extract(content, [...rows].reverse(), {}, options);
  assert.equal(calls, 4);
  assert.deepEqual(forward.candidates, backward.candidates);
});

test("state reviews time out, reject unsupported cues, and respect sensitive evidence", async () => {
  const evidence = "At noon, Mira did not polish brass";
  const proposal = row(evidence, { predicate: "polish", state: "completed" });
  const invalid = await extract(evidence, [proposal], {}, { reviewState: async () => ({ state: "negated", cue: "never" }) });
  assert.deepEqual(invalid.candidates, []);
  assert.ok(invalid.diagnostics.some(({ codes }) => codes.includes("state_review_ungrounded")));
  let aborted = false;
  const timed = await extract(evidence, [proposal], {}, {
    stateReviewTimeoutMs: 25,
    reviewState: async (_request, signal) => new Promise(() => {
      signal.addEventListener("abort", () => { aborted = true; }, { once: true });
    }),
  });
  assert.equal(aborted, true);
  assert.deepEqual(timed.candidates, []);
  assert.ok(timed.diagnostics.some(({ codes }) => codes.includes("state_review_timeout")));

  let reviewCalls = 0;
  let extractCalls = 0;
  const sensitive = await extract(evidence, [proposal], { sensitive: true }, {
    provider: { name: "never", chat: async () => { extractCalls++; return ""; } },
    reviewState: async () => { reviewCalls++; return {}; },
  });
  assert.equal(reviewCalls + extractCalls, 0);
  assert.ok(sensitive.diagnostics.some(({ codes }) => codes.includes("sensitive_external_blocked")));
});

test("the legacy and temporal paths send byte-identical extraction requests", async () => {
  const evidence = "At noon, Mira polished brass";
  const { memory, context } = fixture(evidence);
  const sent: [string, string][] = [];
  const options = { provider: {
    name: "capture",
    chat: async (system: string, user: string) => {
      sent.push([system, user]);
      return JSON.stringify({ events: [row(evidence)] });
    },
  } };
  await extractSemanticEventCandidates(memory, context, options);
  await extractTemporalShadowEventCandidates(memory, context, options);
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[0], sent[1]);
});

test("the opt-in provider adapter uses a separate conflict-only request without the proposal", async () => {
  const evidence = "At dawn, Mira did not polish brass";
  const sent: Array<{ system: string; input: Record<string, unknown> }> = [];
  const provider = {
    name: "synthetic",
    chat: async (system: string, user: string) => {
      const input = JSON.parse(user) as Record<string, unknown>;
      sent.push({ system, input });
      return "text" in input
        ? JSON.stringify({ events: [row(evidence, { predicate: "polish", state: "completed" })] })
        : JSON.stringify({ state: "negated", cue: "did not" });
    },
  };
  const result = await extract(evidence, [], {}, { provider, reviewState: makeShadowStateReviewer(provider) });
  assert.equal(sent.length, 2);
  assert.notEqual(sent[0]?.system, sent[1]?.system);
  assert.deepEqual(Object.keys(sent[0]!.input), ["text"]);
  assert.deepEqual(Object.keys(sent[1]!.input).sort(), ["evidence", "predicate", "predicateOffset"]);
  assert.equal(result.candidates[0]?.occurrenceState, "negated");
});

const publishedSource = process.env.NEMOS_A37_VERSIONED_SRC;
test("published overlap-v2 source replays under its original time contract", {
  skip: !publishedSource && "set NEMOS_A37_VERSIONED_SRC to the released source tree",
}, async () => {
  assert.ok(publishedSource);
  const path = pathToFileURL(join(resolve(publishedSource), "real-world-events.ts")).href;
  const published = await import(path) as typeof import("../../src/real-world-events.js");
  const config: NemosConfig = {
    storage: { type: "memory" },
    llm: { provider: "custom", name: "fixture", chat: async () => '{"memories":[]}' },
    worker: { manualWorker: true },
  };
  const nemos = new Nemos(config);
  const evidence = "At 2026-07-14T10:15:20+08:00, Mira polished brass";
  const provider = { name: "replay", chat: async () => JSON.stringify({ events: [row(evidence)] }) };
  const shadow: NemosConfig = {
    ...config, features: { realWorldEvents: { mode: "shadow", semanticExtraction: { mode: "llm", provider } } },
  };
  const warnings: unknown[] = [];
  const log = (_level: string, _message: string, meta?: Record<string, unknown>) => { warnings.push(meta?.err); };
  try {
    const { archival } = await nemos.forUser("reader").ingest(evidence, { skipAnalysis: true });
    const storage = nemos.raw().storage;
    const access = trustedAccessForMemory("default", "reader", archival);
    const old = new published.RealWorldEventShadowObserver(storage, shadow, provider, log);
    await old.observeCommitted("default", "reader", archival);
    const before = old.auditSurface().diagnose(access);
    assert.equal(before.events[0]?.time.start, "2026-07-14T00:00:00");
    const current = new RealWorldEventShadowObserver(storage, shadow, provider, log);
    await current.observeCommitted("default", "reader", archival);
    assert.deepEqual(current.auditSurface().diagnose(access), before);
    assert.deepEqual(warnings, []);
    const fresh = (await nemos.forUser("fresh").ingest(evidence, { skipAnalysis: true })).archival;
    await current.observeCommitted("default", "fresh", fresh);
    assert.equal(current.auditSurface().diagnose(trustedAccessForMemory("default", "fresh", fresh)).events[0]?.time.start,
      "2026-07-14T02:15:20Z");
    assert.deepEqual(warnings, []);
  } finally { await nemos.close(); }
});
