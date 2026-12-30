import assert from "node:assert/strict";
import { test } from "node:test";
import { Nemos } from "../../src/index.js";

function fixture() {
  return new Nemos({ storage: { type: "memory" }, embedding: { provider: "none" }, worker: { manualWorker: true },
    llm: { provider: "custom", name: "offline-fixture", chat: async () => { throw new Error("unexpected model call"); } },
    features: { keyEvidenceShadow: { enabled: true }, autoLinking: false } });
}

test("ordinary labeled dates and narrative survive as legacy leads without establishing coverage", async () => {
  for (const [query, source] of [
    ["When was the Orchid relay inspected?", "Inspection record: the Orchid relay — 2025-04-18."],
    ["what does the heather console support?", "Service note: the Heather console supports an external pedal."],
    ["\u9752\u8c37\u4e2d\u7ee7\u4f55\u65f6\u5de1\u68c0\uff1f", "\u6863\u6848\u6458\u5f55\uff1a\u9752\u8c37\u4e2d\u7ee7 — 2025-04-18\u3002"],
  ] as const) {
    const nemos = fixture();
    try {
      const user = nemos.forUser("reader");
      const { archival } = await user.ingest(source, { skipAnalysis: true });
      const packet = await user.recall(query, { layers: ["archival"], includeEvidence: true });
      assert.ok(packet.reliable && packet.items.some(({ memory }) => memory.id === archival.id));
      const before = structuredClone(packet);
      const result = user.recallKeyEvidenceShadow(packet, { strategy: "enhanced" });
      assert.deepEqual(packet, before);
      assert.equal(result.status, "partial");
      assert.deepEqual(result.evidence, []);
      assert.deepEqual(result.coverage.matched, []);
      assert.deepEqual(result.update?.transitions, []);
      const [weak] = result.weakEvidence ?? [];
      assert.ok(weak);
      assert.equal(weak.basis, "alpha37_candidate");
      assert.equal(weak.confidence, "low");
      assert.equal(weak.sourceMemoryId, archival.id);
      assert.equal(source.slice(weak.start, weak.end), weak.text);
      assert.equal(result.budget.usedChars, weak.text.length);
      assert.equal(result.diagnostics?.weak.legacySelected, 1);
      assert.deepEqual(user.recallKeyEvidenceShadow(packet, { strategy: "enhanced", maxChars: weak.text.length - 1 }).weakEvidence, []);
      nemos.raw().storage.retractRealWorldObservationsBySource("default", "reader", archival.id, "2026-03-12T00:00:00Z", "fixture");
      const revoked = user.recallKeyEvidenceShadow(packet, { strategy: "enhanced" });
      assert.deepEqual(revoked.weakEvidence, []);
      assert.equal(revoked.diagnostics?.weak.legacyEligible, 0);
    } finally { await nemos.close(); }
  }
});

test("legacy admission still refuses another owner, multiple owners, a question and uncertain or cross-domain values", async () => {
  const cases = [
    ["When was the Frost junction inspection?", "Operations log: the Glade junction inspection — 2025-05-20."],
    ["When was the Frost junction inspection?", "Operations log: the Frost junction and the Glade junction inspection — 2025-05-20."],
    ["When was the Frost junction inspection?", "Operations log: could the Frost junction inspection be 2025-05-20?"],
    ["When was the Frost junction inspection?", "Operations log: the Frost junction inspection was rumored to be on 2025-05-20."],
    ["What was the duration of the Frost junction intake?", "Operations log: the Frost junction intake was $25."],
  ] as const;
  for (const [query, source] of cases) {
    const nemos = fixture();
    try {
      const user = nemos.forUser("reader");
      const { archival } = await user.ingest(source, { skipAnalysis: true });
      const packet = await user.recall(query, { layers: ["archival"], includeEvidence: true });
      assert.ok(packet.reliable && packet.items.some(({ memory }) => memory.id === archival.id), source);
      const result = user.recallKeyEvidenceShadow(packet, { strategy: "enhanced" });
      assert.deepEqual(result.weakEvidence, [], source);
      assert.deepEqual(result.update?.transitions, [], source);
    } finally { await nemos.close(); }
  }
});

test("a true update is never eligible for an alpha37 fallback", async () => {
  const nemos = fixture();
  try {
    const user = nemos.forUser("reader");
    await user.ingest("Service note: the Kelp controller timeout is 8 seconds.", { skipAnalysis: true });
    const packet = await user.recall("How did the Kelp controller timeout change?", { layers: ["archival"] });
    const result = user.recallKeyEvidenceShadow(packet, { strategy: "enhanced" });
    assert.deepEqual(result.weakEvidence, []);
    assert.deepEqual(result.update?.transitions, []);
  } finally { await nemos.close(); }
});
