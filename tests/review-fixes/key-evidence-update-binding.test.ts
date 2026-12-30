import assert from "node:assert/strict";
import { test } from "node:test";
import { Nemos } from "../../src/index.js";

function localMemory() {
  return new Nemos({ storage: { type: "memory" }, embedding: { provider: "none" },
    llm: { provider: "custom", name: "offline-binding", chat: async () => { throw new Error("unexpected provider call"); } },
    features: { keyEvidenceShadow: { enabled: true }, autoLinking: false }, worker: { manualWorker: true } });
}

test("an update on another field of the recalled entity does not answer the requested update", async () => {
  const nemos = localMemory();
  try {
    const user = nemos.forUser("reader");
    const { archival } = await user.ingest("The Cedar workshop venue changed from Room A to Room B.", { skipAnalysis: true });
    const packet = await user.recall("How did the Cedar workshop fee change?");
    assert.ok(packet.items.some(({ memory }) => memory.id === archival.id));
    const result = user.recallKeyEvidenceShadow(packet, { strategy: "enhanced" });
    assert.notEqual(result.status, "covered");
    assert.deepEqual(result.update?.transitions, []);
  } finally { await nemos.close(); }
});

test("adjacent before and after statements for different populations do not become a transition", async () => {
  const nemos = localMemory();
  try {
    const user = nemos.forUser("reader");
    const { archival } = await user.ingest("The workshop fee was previously $20 per adult. The workshop fee is now $30 per child.", { skipAnalysis: true });
    const packet = await user.recall("How did the workshop fee change?");
    assert.ok(packet.items.some(({ memory }) => memory.id === archival.id));
    const result = user.recallKeyEvidenceShadow(packet, { strategy: "enhanced" });
    assert.notEqual(result.status, "covered");
    assert.deepEqual(result.update?.transitions, []);
  } finally { await nemos.close(); }
});

test("a field phrase that is only a prefix of a different field is not a binding", async () => {
  const nemos = localMemory();
  try {
    const user = nemos.forUser("reader");
    const { archival } = await user.ingest("The harbor membership fee waiver changed from Standard to Expanded.", { skipAnalysis: true });
    const packet = await user.recall("Did the harbor membership fee change?");
    assert.ok(packet.items.some(({ memory }) => memory.id === archival.id));
    assert.deepEqual(user.recallKeyEvidenceShadow(packet, { strategy: "enhanced" }).update, { status: "unresolved", transitions: [] });
  } finally { await nemos.close(); }
});

test("the same explicitly requested denominator keeps a paired update and the original UTF-16 ranges", async () => {
  const nemos = localMemory();
  try {
    const user = nemos.forUser("reader");
    const text = "The archive access charge is now $35 per household. The archive access charge was previously $24 per household.";
    const { archival } = await user.ingest(text, { skipAnalysis: true });
    const scoped = user.recallKeyEvidenceShadow(await user.recall("How did the archive access charge per household change?"), { strategy: "enhanced" });
    assert.equal(scoped.status, "covered");
    assert.equal(scoped.update?.status, "explicit");
    const link = scoped.update?.transitions[0];
    assert.equal(link?.sourceMemoryId, archival.id);
    assert.equal(link?.basis, "paired_statements");
    assert.equal(text.slice(link!.before.start, link!.before.end), "$24 per household");
    assert.equal(text.slice(link!.after.start, link!.after.end), "$35 per household");

    const wrongScope = await user.recall("How did the archive access charge per visitor change?");
    assert.ok(wrongScope.items.some(({ memory }) => memory.id === archival.id));
    assert.deepEqual(user.recallKeyEvidenceShadow(wrongScope, { strategy: "enhanced" }).update, { status: "unresolved", transitions: [] });
  } finally { await nemos.close(); }
});

test("explicit CJK changes keep a matching amount and scope but reject a different population or measurement unit", async () => {
  for (const { text, query, previous, current } of [
    { text: "\u9752\u5c7f\u901a\u884c\u8d39\u7531\uff12\uff11\u5143\u6539\u4e3a\uff13\uff14\u5143\u3002",
      query: "\u9752\u5c7f\u901a\u884c\u8d39\u5982\u4f55\u53d8\u66f4\uff1f", previous: "\uff12\uff11\u5143", current: "\uff13\uff14\u5143" },
    { text: "\u661f\u6e7e\u7968\u4ef7\u753180\u5143\u6bcf\u6210\u4eba\u6539\u4e3a50\u5143\u6bcf\u513f\u7ae5\u3002",
      query: "\u661f\u6e7e\u7968\u4ef7\u5982\u4f55\u53d8\u66f4\uff1f" },
    { text: "The dye threshold changed from 5mg to 10ml.", query: "How did the dye threshold change?" },
  ]) {
    const nemos = localMemory();
    try {
      const user = nemos.forUser("reader");
      const { archival } = await user.ingest(text, { skipAnalysis: true });
      const packet = await user.recall(query);
      assert.ok(packet.items.some(({ memory }) => memory.id === archival.id));
      const result = user.recallKeyEvidenceShadow(packet, { strategy: "enhanced" });
      if (previous && current) {
        assert.equal(result.update?.status, "explicit");
        const link = result.update?.transitions[0]!;
        assert.equal(text.slice(link.before.start, link.before.end), previous);
        assert.equal(text.slice(link.after.start, link.after.end), current);
      } else assert.deepEqual(result.update, { status: "unresolved", transitions: [] });
    } finally { await nemos.close(); }
  }
});
