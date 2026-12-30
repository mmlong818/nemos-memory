import assert from "node:assert/strict";
import { test } from "node:test";
import { Nemos } from "../../src/index.js";

async function evidence(text: string, query: string) {
  const nemos = new Nemos({ storage: { type: "memory" }, embedding: { provider: "none" },
    llm: { provider: "custom", name: "local-proof", chat: async () => { throw new Error("unexpected model call"); } },
    worker: { manualWorker: true }, features: { keyEvidenceShadow: { enabled: true }, autoLinking: false } });
  try {
    const user = nemos.forUser("reader");
    const { archival } = await user.ingest(text, { skipAnalysis: true });
    const packet = await user.recall(query, { layers: ["archival"], includeEvidence: true });
    assert.ok(packet.reliable && packet.items.some(({ memory }) => memory.id === archival.id));
    const result = user.recallKeyEvidenceShadow(packet, { strategy: "enhanced" });
    assert.ok(result.evidence.every((fragment) => fragment.sourceMemoryId === archival.id
      && text.slice(fragment.start, fragment.end) === fragment.text));
    return result;
  } finally { await nemos.close(); }
}

test("a nominal change or current reference is an ordinary fact question", async () => {
  for (const [text, query, expected] of [
    ["The Atlas change approval procedure requires a signed memo.", "What does the Atlas change approval procedure require?", "signed memo"],
    ["The Elm regulator input current is 3 amperes.", "What current does the Elm regulator draw?", "3 amperes"],
  ]) {
    const result = await evidence(text!, query!);
    assert.ok(result.evidence.some((item) => item.text.includes(expected!)), query);
    assert.equal(result.update?.status, "not_detected");
  }
});

test("asking when an action happened does not ask for before and after values", async () => {
  const result = await evidence("The Lantern lab changed its badge color on 2025-08-21.",
    "When did the Lantern lab change its badge color?");
  assert.ok(result.evidence.some(({ text }) => text.includes("2025-08-21")));
  assert.equal(result.update?.status, "not_detected");
});

test("parallel objects do not disqualify an ordinary claim or its shared date", async () => {
  for (const [text, query, expected] of [
    ["The Harbor recorder supports WAV and OGG.", "Which formats does the Harbor recorder support?", "WAV and OGG"],
    ["The Aspen gallery shipped cards and posters on 2025-08-21.", "When did the Aspen gallery ship cards and posters?", "2025-08-21"],
    ["\u7af9\u6eaa\u7535\u53f0\u652f\u6301\u77ed\u6ce2\u4ee5\u53ca\u957f\u6ce2\u3002",
      "\u7af9\u6eaa\u7535\u53f0\u652f\u6301\u54ea\u4e9b\u9891\u6bb5\uff1f", "\u957f\u6ce2"],
  ]) {
    const result = await evidence(text!, query!);
    assert.ok(result.evidence.some((item) => item.text.includes(expected!)), query);
    assert.equal(result.update?.status, "not_detected");
  }
});

test("a bounded introductory insertion preserves a single owner and an exact quote", async () => {
  const result = await evidence("The Kestrel terminal, after inspection, supports longwave.",
    "Which band does the Kestrel terminal support?");
  assert.equal(result.evidence[0]?.text, "The Kestrel terminal, after inspection, supports longwave.");
});

test("two potential owners or measurements in one clause are not treated as a single-owner list", async () => {
  for (const [text, query] of [
    ["The Reed decoder supports Audio and the Reed Mini decoder supports Video.", "Which formats does the Reed decoder support?"],
    ["The Reed decoder supports Audio and staff watch Video.", "Which formats does the Reed decoder support?"],
    ["The Sable kit weighs 2 kg and its spare battery weighs 1 kg.", "How much does the Sable kit weigh?"],
  ]) {
    const result = await evidence(text!, query!);
    assert.equal(result.status, "no_evidence");
    assert.deepEqual(result.update?.transitions, []);
  }
});

test("a transition question frame does not become part of the exact field key", async () => {
  const query = "What changed in the Nimbus gate timeout?";
  const result = await evidence("The Nimbus gate timeout changed from 8 seconds to 12 seconds.", query);
  assert.equal(result.update?.status, "explicit");
  assert.equal(result.update.transitions.length, 1);
  assert.equal((await evidence("The Nimbus gate delay changed from 8 seconds to 12 seconds.", query)).update?.status, "unresolved");
  assert.equal((await evidence("The Nimbus gate timeout changed from 8 ms to 12 seconds.", query)).update?.status, "unresolved");
  const unbound = await evidence("The Nimbus gate delay changed from 8 seconds to 12 seconds.",
    "Explain the Nimbus gate timeout change.");
  assert.deepEqual(unbound.update?.transitions, []);
});
