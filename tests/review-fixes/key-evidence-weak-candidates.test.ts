import assert from "node:assert/strict";
import { test } from "node:test";
import { Nemos } from "../../src/index.js";

const filler = "Storage bins line the corridor. Tool labels are written on paper. ".repeat(460);
const zhFiller = "走廊按顺序陈列工具箱。清单收在柜门内。".repeat(1500);

function sdk(enabled = true) {
  return new Nemos({ storage: { type: "memory" }, embedding: { provider: "none" }, worker: { manualWorker: true },
    llm: { provider: "custom", name: "offline-fixture", chat: async () => { throw new Error("unexpected model call"); } },
    features: { keyEvidenceShadow: { enabled }, autoLinking: false } });
}

test("long official sources can offer low-confidence fragments without proving the requested date", async () => {
  const nemos = sdk();
  try {
    const user = nemos.forUser("weak-reader");
    const input = [
      `The field survey reference is filed. An index is available. The Cinder project opened on 2025-04-23. ${filler}`,
      `The Cinder project closed on 2025-10-03. ${zhFiller}`,
    ];
    const archived = new Map<string, string>();
    for (const text of input) {
      const { archival } = await user.ingest(text, { skipAnalysis: true });
      archived.set(archival.id, text);
    }
    const packet = await user.recall("When did the Cinder project launch its field survey?", { layers: ["archival"], maxResults: 8 });
    assert.ok(packet.reliable && packet.items.length === 2);
    const snapshot = structuredClone(packet);
    const result = user.recallKeyEvidenceShadow(packet, { strategy: "enhanced" });
    assert.deepEqual(packet, snapshot);
    assert.equal(result.status, "partial");
    assert.deepEqual(result.evidence, []);
    assert.deepEqual(result.coverage, { matched: [], missing: ["time"] });
    assert.deepEqual(result.update?.transitions, []);
    const weak = result.weakEvidence ?? [];
    assert.equal(weak.length, 2);
    assert.ok(weak.some(({ text }) => text.includes("2025-04-23")));
    assert.ok(weak.some(({ text }) => text.includes("2025-10-03")));
    assert.ok(weak.every(({ confidence, text, sourceMemoryId, start, end }) => confidence === "low"
      && archived.get(sourceMemoryId)?.slice(start, end) === text && !text.includes("Dune")));
    assert.equal(result.budget.usedChars, weak.reduce((total, snippet) => total + snippet.text.length, 0));
    assert.equal(result.diagnostics?.weak.selected, 2);
    assert.ok((result.diagnostics?.scan.chars ?? Infinity) <= 24_000 * packet.items.length);
    nemos.raw().storage.retractRealWorldObservationsBySource("default", "weak-reader", weak[0]!.sourceMemoryId,
      "2026-03-01T00:00:00Z", "fixture");
    assert.ok(user.recallKeyEvidenceShadow(packet, { strategy: "enhanced" }).weakEvidence?.every((entry) => entry.sourceMemoryId !== weak[0]!.sourceMemoryId));
    assert.equal(user.recallKeyEvidenceShadow(structuredClone(packet), { strategy: "enhanced" }).status, "unrecognized_packet");
  } finally { await nemos.close(); }
});

test("a localized archival date label is a weak lead rather than a proven milestone or amount", async () => {
  const nemos = sdk();
  try {
    const user = nemos.forUser("localized-reader");
    const text = `青栎项目， 2025年4月23日归档。${zhFiller}`;
    await user.ingest(text, { skipAnalysis: true });
    const opts = { layers: ["archival" as const], entities: ["青栎项目"] };
    const packet = await user.recall("青栎项目何时完成最终验收？", opts);
    assert.ok(packet.reliable && packet.items.length === 1);
    const result = user.recallKeyEvidenceShadow(packet, { strategy: "enhanced" });
    assert.equal(result.status, "partial");
    assert.equal(result.weakEvidence?.[0]?.text, "青栎项目， 2025年4月23日归档。");
    assert.deepEqual(result.coverage.matched, []);
    const amount = await user.recall("青栎项目最终验收费用是多少？", opts);
    assert.deepEqual(user.recallKeyEvidenceShadow(amount, { strategy: "enhanced" }).weakEvidence ?? [], []);
  } finally { await nemos.close(); }
});

test("separate comparison facets can surface typed weak leads without combining their values", async () => {
  const nemos = sdk();
  try {
    const user = nemos.forUser("facet-reader");
    for (const text of ["Umber prism, $38.", "Ivory prism, $54. Umber prism and Ivory prism, $77."]) {
      await user.ingest(text, { skipAnalysis: true });
    }
    const packet = await user.recall("Compare Umber prism and Ivory prism in terms of cost.",
      { layers: ["archival"], entities: ["Umber prism", "Ivory prism"], maxResults: 8 });
    assert.ok(packet.reliable && packet.items.length === 2);
    const result = user.recallKeyEvidenceShadow(packet, { strategy: "enhanced" });
    assert.equal(result.status, "partial");
    assert.deepEqual(result.coverage.matched, []);
    assert.deepEqual(new Set(result.weakEvidence?.map(({ text }) => text)), new Set(["Umber prism, $38.", "Ivory prism, $54."]));
    assert.ok(result.weakEvidence?.every(({ matchedFacets, confidence }) => matchedFacets.length === 1 && confidence === "low"));
  } finally { await nemos.close(); }
});

test("weak same-subject neighbours stay verbatim inside one paragraph and never use a different metric", async () => {
  const nemos = sdk();
  try {
    const user = nemos.forUser("neighbour-reader");
    const sources = [
      "A local index identifies the Junebug project. It completed on 2025-08-04.",
      "An index identifies the Junebug project.\n\nIt completed on 2025-08-05.",
      "A reference identifies the Junebug project and the Willow programme. It completed on 2025-08-06.",
      "The Junebug project cost $81. The Junebug project date is not confirmed.",
    ];
    for (const text of sources) await user.ingest(text, { skipAnalysis: true });
    const packet = await user.recall("When did the Junebug project launch its field survey?", { layers: ["archival"], maxResults: 8 });
    const result = user.recallKeyEvidenceShadow(packet, { strategy: "enhanced" });
    assert.equal(result.weakEvidence?.length, 1);
    assert.deepEqual(result.weakEvidence?.map(({ text, kind, basis }) => [text, kind, basis]), [[sources[0], "adjacent", "adjacent_subject"]]);
    assert.deepEqual(user.recallKeyEvidenceShadow(packet, { strategy: "enhanced", includeAdjacent: false }).weakEvidence ?? [], []);
    assert.deepEqual(user.recallKeyEvidenceShadow(packet, { strategy: "enhanced", maxChars: 12 }).weakEvidence ?? [], []);
  } finally { await nemos.close(); }
});

test("confirmed evidence takes the shared budget before weaker fragments, and updates never use the weak path", async () => {
  const nemos = sdk();
  try {
    const user = nemos.forUser("priority-reader");
    const text = "The Fennel project launched its field survey on 2025-02-18.";
    await user.ingest(text, { skipAnalysis: true });
    await user.ingest("The Fennel project opened on 2025-02-01.", { skipAnalysis: true });
    const packet = await user.recall("When did the Fennel project launch its field survey?", { layers: ["archival"], maxResults: 8 });
    const one = user.recallKeyEvidenceShadow(packet, { strategy: "enhanced", maxFragments: 1 });
    assert.deepEqual(one.evidence.map((entry) => entry.text), [text]);
    assert.deepEqual(one.weakEvidence ?? [], []);
    assert.equal(one.status, "covered");
    const updatePacket = await user.recall("How did the Fennel project survey date change?", { layers: ["archival"] });
    const update = user.recallKeyEvidenceShadow(updatePacket, { strategy: "enhanced" });
    assert.deepEqual(update.weakEvidence ?? [], []);
    assert.deepEqual(update.update?.transitions, []);
  } finally { await nemos.close(); }
});
