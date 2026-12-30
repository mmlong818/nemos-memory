import assert from "node:assert/strict";
import { test } from "node:test";
import { Nemos } from "../../src/nemos.js";
import { trustedAccessForMemory } from "../../src/real-world-event-alpha29.js";
import { extractSemanticEventCandidates, extractTemporalShadowEventCandidates, type TemporalShadowExtractionOptions } from "../../src/real-world-event-alpha30.js";
import type { Memory } from "../../src/types.js";
import { visibilityKey } from "../../src/visibility.js";

const anchor = "2033-08-19T10:00:00+08:00";
const en = (evidence: string, predicate = "filed", time_text?: string | null) => ({
  evidence, predicate, subject: "Inez", objects: [], time_text,
});
const zh = (evidence: string, predicate: string) => ({ evidence, predicate, subject: "林青", objects: [] });
function run(content: string, rows: unknown[], options: TemporalShadowExtractionOptions = {}, legacy = false, anchored = true) {
  const memory = { content, scope: "global", layer: "archival", ...(anchored ? {event_at: anchor} : {}) } as Memory;
  return (legacy ? extractSemanticEventCandidates : extractTemporalShadowEventCandidates)(memory, {
    tenantId: "synthetic", userId: "author", spaceId: memory.scope, visibilityKey: visibilityKey(memory, "author"),
  }, { provider: { name: "offline", chat: async () => JSON.stringify({events: rows}) }, ...options });
}

test("Chinese aspect and result expressions remain grounded across predicate boundaries", async () => {
  for (const [content, predicates] of [
    ["交班记录：林青擦干了工作台。", ["擦", "擦干", "擦干了"]],
    ["林青查过了变更清单。", ["查", "查过", "查过了"]],
    ["林青已锁好工具柜。", ["锁", "锁好", "已锁好"]],
    ["林青修毕抽水泵。", ["修毕"]],
    ["交班记录：林青新增一项巡查规则。", ["新增"]],
    ["林青把巡查改至2033年8月20日。", ["改至"]],
  ] as const) {
    for (const predicate of predicates) {
      const result = await run(content, [zh(content, predicate)]);
      const candidate = result.candidates.find(c => c.extractionChannel === "llm");
      assert.equal(candidate?.occurrenceState, "completed", `${content} [${predicate}]`);
      assert.equal(content.slice(candidate!.fragment.start, candidate!.fragment.end), content);
    }
  }
});

test("local cancellation, irregular past, and target-specific uncertainty", async () => {
  const cancelled = "At dusk, Inez called off the booking.";
  assert.ok((await run(cancelled, [])).candidates.some(c => c.occurrenceState === "cancelled"));
  for (const [content, predicate] of [
    ["At dawn, Inez stood by the east entrance.", "stood"],
    ["At dawn, Inez filed the permit reportedly issued last year.", "filed"],
  ]) {
    assert.ok((await run(content, [en(content, predicate)])).candidates.some(c => c.occurrenceState === "completed"), content);
  }
  for (const [content, candidate] of [
    ["At dawn, Inez reportedly filed the permit.", en],
    ["If the clerk signed, Inez filed the permit.", en],
    ["Inez filed the permit unless the office was closed.", en],
    ["At dawn, Inez filed the permit, reportedly.", en],
    ["草案：林青核对完成情况（备选事项）。", (s: string) => zh(s, "核对")],
  ] as const) {
    assert.equal((await run(content, [candidate(content)])).candidates.length, 0, content);
  }
});

test("unrealized actions do not become completed projections", async () => {
  for (const [content, row] of [
    ["At noon, Inez failed to file the permit.", (s: string) => en(s, "file")],
    ["At noon, Inez had not yet filed the permit.", (s: string) => en(s)],
    ["At noon, Inez nearly filed the permit.", (s: string) => en(s)],
    ["林青差点关上了出水阀。", (s: string) => zh(s, "关上了")],
  ] as const) {
    const result = await run(content, [row(content)]);
    assert.ok(result.candidates.every(c => c.occurrenceState !== "completed"), content);
    assert.ok(result.candidates.some(c => c.occurrenceState === "negated" && c.direction === "contradicts"), content);
  }
});

test("a new appointment time is not when the rescheduling happened", async () => {
  const english = "At noon, Inez rescheduled the inspection for 2033-08-27.";
  const chinese = "林青把巡查改至2033年8月20日。";
  for (const [source, row] of [[english, en(english, "rescheduled", "2033-08-27")], [chinese, zh(chinese, "改至")]] as const) {
    const result = await run(source, [row]);
    const event = result.candidates.find(c => c.extractionChannel === "llm");
    assert.equal(event?.occurrenceState, "completed");
    assert.equal(event?.time.start, null);
    assert.ok(result.diagnostics.some(d => d.codes.includes("time_schedule_destination")));
  }
  const planned = "On 2033-08-27, Inez will file the permit.";
  const event = (await run(planned, [en(planned, "file", "2033-08-27")])).candidates.find(c => c.extractionChannel === "llm");
  assert.equal(event?.occurrenceState, "planned");
  assert.equal(event?.time.start, "2033-08-27T00:00:00");
});

test("grounded time can remain unknown; invalid and out-of-clause assertions remain rejected", async () => {
  const relative = "Three days ago, Inez filed the permit.";
  assert.equal((await run(relative, [en(relative, "filed", "Three days ago")])).candidates[0]?.time.start, "2033-08-15T16:00:00Z");
  const legacy = await run(relative, [en(relative, "filed", "Three days ago")], {}, true);
  assert.ok(legacy.diagnostics.some(d => d.codes.includes("time_not_grounded")));
  for (const [lead, request] of [["Last night", "Last night"], ["At dusk", "  "], ["Yesterday", "Yesterday"]]) {
    const source = `${lead}, Inez filed the permit.`;
    const llm = (await run(source, [en(source, "filed", request)], {}, false, false)).candidates.find(c => c.extractionChannel === "llm");
    assert.equal(llm?.time.start, null, lead);
  }
  const alternative = "At 2033-08-16T10:15Z or 2033-08-17T10:15Z, Inez filed the permit.";
  const ambiguous = await run(alternative, [en(alternative, "filed", "2033-08-16")]);
  assert.equal(ambiguous.candidates.find(c => c.extractionChannel === "llm")?.time.start, null);
  assert.ok(ambiguous.diagnostics.some(d => d.codes.includes("time_ambiguous")));
  const other = "At dusk, Inez filed the permit; on 2033-08-17 Ivo locked the cabinet.";
  const coordinated = "At dusk, Inez filed the permit and last night Ivo stood by the gate.";
  const repeated = "At 2033-08-16T10:15Z or 2033-08-16T12:15Z, Inez filed the permit.";
  const invalid = "At 2033-08-16T10:15+19:00, Inez filed the permit.";
  for (const [source, time] of [[other, "2033-08-17"], [other, "2033-08-10"], [alternative, "10:15"], [other, "the permit"],
    [coordinated, "last night"], [repeated, "2033-08-16"], [invalid, "2033-08-16"]]) {
    assert.ok((await run(source, [en(source, "filed", time)])).diagnostics.some(d => d.codes.includes("time_not_grounded")), time);
  }
});

test("mixed batch restores independent facts and only reviews grounded conflicts", async () => {
  const a = "值班记录：林青新增一条检查规则。";
  const b = "Last night, Inez stood by the gate.";
  const c = "At dusk, Inez did not file the permit.";
  const d = "If cleared, Inez filed the permit.";
  const content = [a, b, c, d].join("\n");
  const rows = [zh(a, "新增"), en(b, "stood", "Last night"), { ...en(c, "file"), state: "completed" }, en(d)];
  let calls = 0;
  const options = { reviewState: async () => { calls++; return {state:"negated",cue:"did not"}; } };
  const off = await run(content, rows);
  const on = await run(content, rows, options);
  const reversed = await run(content, [...rows].reverse(), options);
  assert.deepEqual(off.candidates.map(c => c.occurrenceState), ["completed", "completed"]);
  assert.deepEqual(on.candidates.map(c => c.occurrenceState), ["completed", "completed", "negated"]);
  assert.deepEqual(on.candidates, reversed.candidates);
  assert.equal(calls, 2);

  const sdk = new Nemos({ storage:{type:"memory"}, worker:{manualWorker:true},
    llm:{provider:"custom", chat: async () => { throw Error("unexpected SDK LLM"); }},
    features:{realWorldEvents:{mode:"shadow",semanticExtraction:{mode:"llm",
      provider:{name:"offline",chat: async()=>JSON.stringify({events:rows})}, stateReview:{mode:"custom",review:options.reviewState},
    }}},
  });
  try {
    const { archival } = await sdk.forUser("author").ingest(content, {skipAnalysis:true});
    const audit = sdk.realWorldEventShadow().diagnose(trustedAccessForMemory("default", "author", archival));
    assert.deepEqual(audit.observations.filter(o => o.source_fragment).map(o => o.direction).sort(), ["contradicts", "supports", "supports"]);
    assert.equal(audit.events.length, 2);
    assert.equal(calls, 3);
  } finally { await sdk.close(); }
});
