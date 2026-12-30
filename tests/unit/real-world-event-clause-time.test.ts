import assert from "node:assert/strict";
import { test } from "node:test";
import { Nemos } from "../../src/index.js";
import type { SemanticEventExtractionDiagnostic } from "../../src/types.js";
import { visibilityKey } from "../../src/visibility.js";

async function ingest(text: string, events?: unknown[], contentDate?: string) {
  const userId = "clause-time";
  const nemos = new Nemos({
    storage: { type: "sqlite", path: ":memory:" },
    worker: { manualWorker: true },
    llm: { provider: "custom", name: "synthetic", chat: async () => JSON.stringify({ events }) },
    features: { realWorldEvents: { mode: "shadow", semanticExtraction: { mode: events ? "llm" : "local" } } },
  });
  try {
    const { archival } = await nemos.forUser(userId).ingest(text, { skipAnalysis: true, contentDate });
    assert.equal(archival.content, text);
    const result = nemos.realWorldEventShadow().diagnose({
      tenantId: "default", userId, spaceId: archival.scope,
      visibilityKey: visibilityKey(archival, userId), viewer: { userId },
    });
    const source = result.observations.find((item) => item.source_fragment === null);
    const diagnostics = source?.asserted_attributes.semantic_extraction_diagnostics as SemanticEventExtractionDiagnostic[] | undefined;
    return { ...result, diagnostics };
  } finally { await nemos.close(); }
}

test("coordinated action keeps its leading date and object out of the previous action", async () => {
  const text = "Iris tuned the piano and on 2026-09-21 Kira packed the speakers.";
  const first = { evidence: text, predicate: "tuned", subject: "Iris", objects: ["the piano"] };
  const { events, observations, diagnostics } = await ingest(text, [
    first,
    { ...first, time_text: "2026-09-21" },
    { ...first, objects: ["the speakers"] },
    { evidence: text, predicate: "packed", subject: "Kira", objects: ["the speakers"], time_text: "2026-09-21" },
  ]);
  const tuned = events.filter(({ event_type }) => event_type === "predicate:tuned");
  const packed = events.filter(({ event_type }) => event_type === "predicate:packed");
  assert.ok(tuned.length > 0);
  assert.ok(tuned.every(({ time }) => time.start === null));
  assert.deepEqual(packed.map(({ time }) => time.start), ["2026-09-21T00:00:00"]);
  assert.ok(observations.every(({ asserted_attributes }) => asserted_attributes.predicate !== "tuned"
    || !(asserted_attributes.objects as string[]).includes("the speakers")));
  assert.ok(diagnostics?.some(({ accepted, codes }) => !accepted && codes.includes("time_not_grounded")));
  assert.ok(diagnostics?.some(({ accepted, codes }) => !accepted && codes.includes("object_not_grounded")));
});

test("a direct date after a coordinated object list still belongs to the same action", async () => {
  const text = "Rina labeled cedar and maple on 2026-09-21.";
  const { observations } = await ingest(text, [
    { evidence: text, predicate: "labeled", subject: "Rina", objects: ["cedar", "maple"], time_text: "2026-09-21" },
  ]);
  assert.ok(observations.some(({ asserted_time, asserted_attributes }) => asserted_attributes.extraction_channel === "llm"
    && JSON.stringify(asserted_attributes.objects) === JSON.stringify(["cedar", "maple"])
    && asserted_time.start === "2026-09-21T00:00:00"));
});

test("legacy intent without a literal action site keeps only an unambiguous source date", async () => {
  const cases = [
    { text: "On 2026-10-12, I checked in for a medical appointment.", type: "medical_encounter", date: "2026-10-12T00:00:00" },
    { text: "I spoke with the venue coordinator on 2026-11-16.", type: "communication", date: "2026-11-16T00:00:00" },
    { text: "Yesterday I spoke with the venue coordinator.", type: "communication", date: "2026-11-15T00:00:00", contentDate: "2026-11-16T12:00:00Z" },
    { text: "I spoke with the venue coordinator.", type: "communication", date: null, contentDate: "2026-11-16T12:00:00Z" },
    { text: "I spoke with the venue coordinator and on 2026-11-16 Kira opened the hall.", type: "communication", date: null },
    { text: "I spoke with the venue coordinator on 2026-11-16 or 2026-11-17.", type: "communication", date: null },
  ];
  for (const { text, type, date, contentDate } of cases) {
    const { observations } = await ingest(text, undefined, contentDate);
    const legacy = observations.filter((item) => item.source_fragment !== null && item.asserted_event_type === type);
    assert.deepEqual(legacy.map(({ asserted_time }) => asserted_time.start), [date], text);
    if (date) assert.ok(legacy[0]?.asserted_time.original_text, text);
  }
});
