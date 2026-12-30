import assert from "node:assert/strict";
import { test } from "node:test";
import { Nemos } from "../../src/index.js";

function local() {
  return new Nemos({ storage: { type: "memory" }, embedding: { provider: "none" }, worker: { manualWorker: true },
    llm: { provider: "custom", name: "offline", chat: async () => { throw new Error("unexpected model call"); } },
    features: { keyEvidenceShadow: { enabled: true }, autoLinking: false } });
}

test("default preserves the released result shape, verbatim quote, and character limit", async () => {
  const nemos = local();
  try {
    const user = nemos.forUser("reader");
    const text = "The Spruce dock is in the east annex.";
    const { archival } = await user.ingest(text, { skipAnalysis: true });
    const packet = await user.recall("Where is the Spruce dock?", { layers: ["archival"], includeEvidence: true });
    assert.ok(packet.reliable);
    assert.deepEqual(user.recallKeyEvidenceShadow(packet), {
      status: "covered", intent: "direct", evidence: [{ sourceMemoryId: archival.id, start: 0, end: text.length,
        text, kind: "sentence", matchedFacets: [] }], coverage: { matched: [], missing: [] },
      budget: { maxChars: 900, usedChars: text.length },
    });
    assert.deepEqual(user.recallKeyEvidenceShadow(packet), user.recallKeyEvidenceShadow(packet, { strategy: "legacy" }));
    assert.equal(user.recallKeyEvidenceShadow(packet, { maxChars: text.length - 1 }).status, "no_evidence");
    assert.equal(user.recallKeyEvidenceShadow(packet, { maxChars: text.length }).budget.usedChars, text.length);
    assert.equal(user.recallKeyEvidenceShadow(packet, { maxFragments: 0 }).budget.usedChars, 0);
    assert.ok(user.recallKeyEvidenceShadow(packet, { strategy: "enhanced" }).diagnostics);
  } finally { await nemos.close(); }
});

test("legacy prefix limit is independent from the enhanced scan budget", async () => {
  const nemos = local();
  try {
    const user = nemos.forUser("reader");
    const early = "The Oriel dock opened on 2025-04-07.";
    const late = "The Oriel dock closed on 2025-05-11.";
    const text = `${early} ${"A plain note remains on file. ".repeat(135)}${late}`;
    await user.ingest(text, { skipAnalysis: true });
    const packet = await user.recall("When did the Oriel dock open?", { layers: ["archival"] });
    const before = structuredClone(packet);
    const legacy = user.recallKeyEvidenceShadow(packet);
    const enhanced = user.recallKeyEvidenceShadow(packet, { strategy: "enhanced" });
    assert.deepEqual(legacy.evidence.map((fragment) => fragment.text), [early]);
    assert.ok(enhanced.evidence.some((fragment) => fragment.text === late));
    assert.equal(enhanced.diagnostics?.scan.chars, text.length);
    assert.equal(enhanced.diagnostics?.scan.windows, 1);
    assert.equal(enhanced.budget.usedChars, [...enhanced.evidence, ...enhanced.weakEvidence ?? []]
      .reduce((chars, fragment) => chars + fragment.text.length, 0));
    assert.deepEqual(packet, before);
  } finally { await nemos.close(); }
});

test("both strategies recheck team grants and retraction on the original packet", async () => {
  const nemos = local();
  try {
    const user = nemos.forUser("reader");
    const viewer = { userId: "reader", teamIds: ["crew"] };
    const { id } = await user.write({ layer: "archival", source: { authoritative: true, origin: "fixture" },
      visibility: { owner: { kind: "team", id: "crew" } }, content: "The Mallow console supports optical audio." });
    const { id: sensitiveId } = await user.write({ layer: "archival", source: { authoritative: true, origin: "fixture" },
      sensitive: true, visibility: { owner: { kind: "team", id: "crew" } }, content: "The Mallow console supports sensitive channels." });
    const query = "What does the Mallow console support?";
    const packet = await user.recall(query, { layers: ["archival"], viewer, includeSensitive: true, includeEvidence: true });
    assert.ok(packet.items.some(({ memory }) => memory.id === id));
    assert.ok(packet.items.some(({ memory }) => memory.id === sensitiveId));
    for (const strategy of [undefined, "enhanced"] as const) {
      assert.equal(user.recallKeyEvidenceShadow(structuredClone(packet), { strategy, viewer }).status, "unrecognized_packet");
      assert.equal(user.recallKeyEvidenceShadow(packet, { strategy }).status, "no_evidence");
      const read = user.recallKeyEvidenceShadow(packet, { strategy, viewer });
      assert.ok(read.evidence.length > 0);
      assert.ok([...read.evidence, ...read.weakEvidence ?? []].every(({ sourceMemoryId }) => sourceMemoryId === id));
    }
    nemos.raw().storage.retractRealWorldObservationsBySource("default", "reader", id, "2026-03-07T00:00:00Z", "fixture");
    for (const strategy of [undefined, "enhanced"] as const) {
      const read = user.recallKeyEvidenceShadow(packet, { strategy, viewer });
      assert.equal(read.status, "no_evidence");
      assert.deepEqual(read.evidence, []);
      assert.deepEqual(read.weakEvidence ?? [], []);
    }
  } finally { await nemos.close(); }
});
