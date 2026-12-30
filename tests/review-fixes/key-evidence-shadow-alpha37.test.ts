import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Nemos } from "../../src/index.js";
import type { MemoryPacket, NemosConfig, StorageConfig } from "../../src/index.js";

function config(storage: StorageConfig, flag = { enabled: true }, chat = async () => {
  throw new Error("the test must not call a provider");
}): NemosConfig {
  return {
    storage, embedding: { provider: "none" },
    llm: { provider: "custom", name: "key-evidence-test", chat },
    features: { keyEvidenceShadow: flag, autoLinking: false },
    worker: { manualWorker: true },
  };
}

const reader = (packet: MemoryPacket) => ({ ...packet, trace_id: "ignored" });
const archiveSource = { authoritative: true, origin: "test" };

test("key evidence shadow is opt-in, does not change the reader, and never invokes a provider", async () => {
  const flag = { enabled: false };
  let providerCalls = 0;
  const nemos = new Nemos(config({ type: "memory" }, flag, async () => {
    providerCalls++;
    throw new Error("unexpected model call");
  }));
  try {
    const user = nemos.forUser("alice");
    const { archival } = await user.ingest("The Cedar project has a cost report. It cost 850 USD. A separate bid was archived.",
      { skipAnalysis: true });
    const query = "What was the total cost of the Cedar project?";
    const off = await user.recall(query);
    assert.equal(user.recallKeyEvidenceShadow(off).status, "disabled");
    flag.enabled = true;
    const on = await user.recall(query);
    assert.deepEqual(reader(on), reader(off));
    assert.equal(user.recallKeyEvidenceShadow(off).status, "unrecognized_packet");
    const snapshot = structuredClone(on);
    const supplemental = user.recallKeyEvidenceShadow(on);
    assert.equal(supplemental.intent, "statistics");
    assert.equal(supplemental.status, "covered");
    assert.deepEqual(supplemental.coverage, { matched: ["measurement", "metric:cost"], missing: [] });
    const [fragment] = supplemental.evidence;
    assert.equal(fragment.sourceMemoryId, archival.id);
    assert.equal(fragment.kind, "adjacent");
    assert.equal(fragment.text, archival.content.slice(fragment.start, fragment.end));
    assert.match(fragment.text, /850 USD/);
    assert.doesNotMatch(fragment.text, /separate bid/);
    assert.equal(user.recallKeyEvidenceShadow(on, { includeAdjacent: false }).status, "no_evidence");
    assert.equal(user.recallKeyEvidenceShadow(on, { maxChars: fragment.text.length - 1 }).evidence.length, 0);
    assert.equal(user.recallKeyEvidenceShadow(on, { maxChars: fragment.text.length }).budget.usedChars, fragment.text.length);
    assert.equal(user.recallKeyEvidenceShadow(on, { maxFragments: 0 }).evidence.length, 0);
    assert.equal(user.recallKeyEvidenceShadow(await user.recall("")).status, "no_evidence");
    const disabledEvidence = await user.recall(query, { includeEvidence: false });
    assert.equal(user.recallKeyEvidenceShadow(disabledEvidence).status, "no_evidence");
    assert.deepEqual(on, snapshot);
    assert.equal(user.recallKeyEvidenceShadow(structuredClone(on)).status, "unrecognized_packet");
    assert.equal(nemos.forUser("alice").recallKeyEvidenceShadow(on).status, "unrecognized_packet");
    assert.equal(providerCalls, 0);
  } finally {
    await nemos.close();
  }
});

test("Chinese comparison preserves separate metric evidence and UTF-16 source offsets", async () => {
  const nemos = new Nemos(config({ type: "memory" }));
  try {
    const user = nemos.forUser("alice");
    const [{ archival: first }, { archival: second }] = [
      await user.ingest("\ud83d\udccc \u4e91\u6749\u65b9\u6848\u5df2\u767b\u8bb0\u3002\u4e91\u6749\u65b9\u6848\u7684\u8d39\u7528\u4e3a240\u5143\u3002", { skipAnalysis: true }),
      await user.ingest("\u677e\u67cf\u65b9\u6848\u7684\u8d39\u7528\u4e3a310\u5143\u3002\u677e\u67cf\u65b9\u6848\u5c1a\u672a\u9a8c\u6536\u3002", { skipAnalysis: true }),
    ];
    const packet = await user.recall("\u6bd4\u8f83\u4e91\u6749\u65b9\u6848\u548c\u677e\u67cf\u65b9\u6848\u7684\u8d39\u7528\u3002", {
      entities: ["\u4e91\u6749\u65b9\u6848", "\u677e\u67cf\u65b9\u6848"],
    });
    const shadow = user.recallKeyEvidenceShadow(packet);
    assert.equal(shadow.status, "covered");
    assert.equal(shadow.intent, "comparison");
    const originals = new Map([[first.id, first.content], [second.id, second.content]]);
    assert.equal(shadow.evidence.length, 2);
    assert.ok(shadow.evidence.every((entry) =>
      originals.get(entry.sourceMemoryId)?.slice(entry.start, entry.end) === entry.text));
    assert.equal(shadow.evidence.find((entry) => entry.sourceMemoryId === first.id)?.start, first.content.indexOf("\u4e91\u6749\u65b9\u6848\u7684\u8d39\u7528"));
  } finally {
    await nemos.close();
  }
});

test("comparison, measurement and temporal coverage are explicit and respect a tight budget", async () => {
  const nemos = new Nemos(config({ type: "memory" }));
  try {
    const user = nemos.forUser("alice");
    const copper = await user.ingest("The Copper relay has a weight of 4 kg.", { skipAnalysis: true });
    const bronze = await user.ingest("The Bronze relay has a weight of 7 kg.", { skipAnalysis: true });
    const query = "Compare Copper relay and Bronze relay on weight.";
    const compare = await user.recall(query, { entities: ["Copper relay", "Bronze relay"], maxResults: 10 });
    const both = user.recallKeyEvidenceShadow(compare);
    assert.equal(both.intent, "comparison");
    assert.equal(both.status, "covered");
    assert.deepEqual(new Set(both.evidence.map((entry) => entry.sourceMemoryId)),
      new Set([copper.archival.id, bronze.archival.id]));
    assert.deepEqual(both.coverage.matched, ["facet:copper relay", "facet:bronze relay", "measurement", "metric:weight"]);
    const one = user.recallKeyEvidenceShadow(compare, { maxFragments: 1 });
    assert.equal(one.status, "partial");
    assert.equal(one.evidence.length, 1);
    assert.equal(one.coverage.missing.length, 1);

    const dates = await user.ingest("The generator outage began on 2026-03-01. The generator outage ended on 2026-03-09.",
      { skipAnalysis: true });
    const timeline = await user.recall("What was the span from earliest to latest generator outage dates?");
    const temporal = user.recallKeyEvidenceShadow(timeline);
    assert.equal(temporal.intent, "temporal");
    assert.equal(temporal.status, "covered");
    assert.ok(temporal.coverage.matched.includes("multiple_times"));
    assert.ok(temporal.evidence.every((entry) => entry.sourceMemoryId === dates.archival.id
      && dates.archival.content.slice(entry.start, entry.end) === entry.text));
    assert.ok(user.recallKeyEvidenceShadow(timeline, { maxFragments: 1 }).coverage.missing.includes("multiple_times"));

    await user.ingest("The Juniper proposal has a cost report. Its total is not confirmed.",
      { skipAnalysis: true });
    const noAmount = await user.recall("What was the total cost of the Juniper proposal?");
    assert.equal(user.recallKeyEvidenceShadow(noAmount).status, "no_evidence");
    assert.deepEqual(user.recallKeyEvidenceShadow(noAmount).evidence, []);
    const metricPacket = await user.recall("Compare the total cost and duration of the Juniper proposal.");
    assert.equal(user.recallKeyEvidenceShadow(metricPacket).status, "no_evidence");
    await user.ingest("The Juniper proposal cost 240 USD.", { skipAnalysis: true });
    const oneMetric = user.recallKeyEvidenceShadow(await user.recall("What was the total cost and duration of the Juniper proposal?"));
    assert.equal(oneMetric.status, "partial");
    assert.ok(oneMetric.coverage.matched.includes("metric:cost"));
    assert.ok(oneMetric.coverage.missing.includes("metric:duration"));
  } finally {
    await nemos.close();
  }
});

for (const backend of ["memory", "sqlite"] as const) {
  test(`key evidence ${backend} enforces authentic provenance, live grants and source revocation`, async () => {
    const dir = await mkdtemp(join(tmpdir(), "nemos-key-evidence-"));
    const storage: StorageConfig = backend === "sqlite" ? { type: "sqlite", path: join(dir, "memory.db") } : { type: "memory" };
    const nemos = new Nemos(config(storage));
    try {
      const user = nemos.forUser("alice");
      const team = { owner: { kind: "team", id: "crew" } } as const;
      const archival = await user.write({
        layer: "archival", scope: "project:a", source: archiveSource, visibility: team,
        content: "The Larch project costs 700 USD. The Larch project budget was approved.",
      });
      const readerMemory = await user.write({
        layer: "episodic", scope: "project:a", visibility: team,
        source: { authoritative: false, origin: "test" }, archival_ref: archival.id,
        content: "The Larch project costs 700 USD.",
      });
      const unrelated = await user.write({
        layer: "archival", scope: "project:b", source: archiveSource, visibility: team,
        content: "The Larch project costs 900 USD.",
      });
      const options = { scope: "project:a", layers: ["episodic" as const], viewer: { userId: "alice", teamIds: ["crew"] } };
      const query = "What was the total cost of the Larch project?";
      const packet = await user.recall(query, options);
      assert.ok(packet.items.some((item) => item.memory.id === readerMemory.id));
      assert.equal(user.recallKeyEvidenceShadow(packet).status, "no_evidence", "old team grants are not assumed");
      assert.equal(user.recallKeyEvidenceShadow(packet, { viewer: { userId: "bob", teamIds: ["crew"] } }).status,
        "unrecognized_packet");
      const slice = user.recallKeyEvidenceShadow(packet, { viewer: options.viewer });
      assert.equal(slice.status, "covered");
      assert.deepEqual(new Set(slice.evidence.map((fragment) => fragment.sourceMemoryId)), new Set([archival.id]));
      packet.items[0]!.memory.archival_ref = unrelated.id;
      assert.deepEqual(user.recallKeyEvidenceShadow(packet, { viewer: options.viewer }), slice);
      assert.equal(nemos.forUser("bob").recallKeyEvidenceShadow(packet, { viewer: options.viewer }).status, "unrecognized_packet");

      const legacyPacket = await user.recall(query, { scope: "project:a", layers: ["episodic"] });
      assert.equal(user.recallKeyEvidenceShadow(legacyPacket, { viewer: options.viewer }).status, "no_evidence",
        "presenting a new grant cannot expand a packet issued without that grant");
      nemos.raw().storage.retractRealWorldObservationsBySource("default", "alice", archival.id, new Date().toISOString(), "test");
      assert.equal(user.recallKeyEvidenceShadow(packet, { viewer: options.viewer }).status, "no_evidence");
      assert.equal(nemos.raw().storage.get("default", "alice", "archival", archival.id)?.content, archival.content);
    } finally {
      await nemos.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
}
