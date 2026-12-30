import assert from "node:assert/strict";
import { test } from "node:test";
import { extractSemanticEventCandidates, extractTemporalShadowEventCandidates } from "../../src/real-world-event-alpha30.js";
import type { Memory } from "../../src/types.js";
import { visibilityKey } from "../../src/visibility.js";

type Proposal = { evidence: string; subject: string; predicate: string; objects: string[]; time_text: string };

function extract(
  content: string, proposal: Proposal, run = extractTemporalShadowEventCandidates,
) {
  const memory = { content, layer: "archival", scope: "global" } as Memory;
  return run(memory, {
    tenantId: "synthetic", userId: "reader", spaceId: memory.scope, visibilityKey: visibilityKey(memory, "reader"),
  }, { provider: { name: "synthetic", chat: async () => JSON.stringify({ events: [proposal] }) } });
}

function varnishing(evidence: string, time_text: string): Proposal {
  return { evidence, subject: "Nara", predicate: "varnished", objects: ["maple"], time_text };
}

test("a quote of the complete civil date preserves the full offset timestamp and the old date interpretation", async () => {
  const literal = "2031-02-08T00:16:42+09:00";
  const evidence = `At ${literal}, Nara varnished maple`;
  const description = "\ud83d\udccc " + evidence + ".";
  const proposal = varnishing(evidence, "2031-02-08");
  const current = await extract(description, proposal);
  const full = await extract(description, { ...proposal, time_text: literal });
  assert.equal(current.candidates.length, 1);
  const [event] = current.candidates;
  assert.equal(description.slice(event!.fragment.start, event!.fragment.end), evidence);
  assert.deepEqual(event!.time, full.candidates[0]?.time);
  assert.equal(event!.time.original_text, literal);
  assert.equal(event!.time.precision, "instant");
  assert.equal(event!.time.start, "2031-02-07T15:16:42Z");
  assert.equal(event!.time.end, "2031-02-07T15:16:43Z");
  const legacy = await extract(description, proposal, extractSemanticEventCandidates);
  assert.equal(legacy.candidates[0]?.time.precision, "day");
  assert.equal(legacy.candidates[0]?.time.original_text, "2031-02-08");
});

test("date endpoints and a literal interval ending on a complete date preserve the full Chinese interval", async () => {
  const first = "2032-03-04T09:00:00+08:00";
  const second = "2032-03-05T11:30:00+08:00";
  const interval = `${first}\u5230${second}`;
  const evidence = `\u4ece${interval}\uff0c\u8bb8\u5b89\u68c0\u4fee\u4e86\u9600\u95e8`;
  const proposal = {
    evidence, subject: "\u8bb8\u5b89", predicate: "\u68c0\u4fee", objects: ["\u9600\u95e8"],
  };
  for (const quote of ["2032-03-04", "2032-03-05", `${first}\u52302032-03-05`, `\u4ece${first}\u52302032-03-05`]) {
    const result = await extract(evidence, { ...proposal, time_text: quote });
    const event = result.candidates.find(({ extractionChannel }) => extractionChannel === "llm");
    assert.equal(event?.time.original_text, interval, quote);
    assert.equal(event.time.start, "2032-03-04T01:00:00Z");
    assert.equal(event.time.end, "2032-03-05T03:30:00Z");
    assert.equal(event.time.timezone, "+08:00");
  }
  for (const quote of ["2032-03-04\u52302032-03-05", `${first}\u52302032-03`, `${first}\u52302032-03-05T11:30`]) {
    const result = await extract(evidence, { ...proposal, time_text: quote });
    assert.ok(result.diagnostics.some(({ channel, codes }) => channel === "llm" && codes.includes("time_not_grounded")), quote);
  }
});

test("a repeated date, invalid clock, partial timestamp and non-date substrings are not new time references", async () => {
  const literal = "2031-02-08T10:15:42+09:00";
  const evidence = `At ${literal}, Nara varnished maple`;
  const invalid = "At 2031-02-08T10:15:42+19:00, Nara varnished maple";
  const repeated = `From ${literal} to 2031-02-08T11:26:00+09:00, Nara varnished maple`;
  for (const [body, quote] of [
    [evidence, "2031"], [evidence, "2031-02"], [evidence, "02-08"], [evidence, "10:15:42"],
    [evidence, "2031-02-08T10:15:42"], [invalid, "2031-02-08"], [repeated, "2031-02-08"],
  ] as const) {
    const result = await extract(body, varnishing(body, quote));
    assert.ok(result.diagnostics.some(({ channel, codes }) => channel === "llm" && codes.includes("time_not_grounded")), quote);
    assert.equal(result.candidates.some(({ extractionChannel }) => extractionChannel === "llm"), false, quote);
  }
});

test("an exact date within alternative timestamps keeps the action, not either date", async () => {
  const evidence = "At 2031-02-08T10:15:42+09:00 or 2031-02-09T11:26:00+09:00, Nara varnished maple";
  for (const quote of ["2031-02-08", "2031-02-09"]) {
    const result = await extract(evidence, varnishing(evidence, quote));
    const event = result.candidates.find(({ extractionChannel }) => extractionChannel === "llm");
    assert.equal(event?.evidence, evidence);
    assert.equal(event.occurrenceState, "completed");
    assert.deepEqual(event.time, { start: null, end: null, precision: "unknown", timezone: null, resolution: "unknown", confidence: 0 });
    assert.ok(result.diagnostics.some(({ channel, accepted, codes }) => channel === "llm" && accepted && codes.includes("time_ambiguous")));
  }
  const invented = await extract(evidence, varnishing(evidence, "2031-02-10"));
  assert.ok(invented.diagnostics.some(({ channel, codes }) => channel === "llm" && codes.includes("time_not_grounded")));
  assert.ok(invented.candidates.every(({ extractionChannel }) => extractionChannel !== "llm"));
});

test("a timestamp in another sentence or clause cannot ground the date of this action", async () => {
  for (const separator of [". ", "; ", "\n"]) {
    const evidence = `At dusk, Nara varnished maple${separator}At 2031-02-08T00:16:42+09:00, Ivo shaped clay`;
    const result = await extract(evidence, varnishing(evidence, "2031-02-08"));
    assert.ok(result.diagnostics.some(({ channel, codes }) => channel === "llm" && codes.includes("time_not_grounded")), separator);
    assert.equal(result.candidates.some(({ extractionChannel }) => extractionChannel === "llm"), false, separator);
  }
});
