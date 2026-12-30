import assert from "node:assert/strict";
import { test } from "node:test";
import { Nemos, type KeyEvidenceShadowResult } from "../../src/index.js";

function localMemory() {
  return new Nemos({
    storage: { type: "memory" },
    embedding: { provider: "none" },
    llm: { provider: "custom", name: "local-evidence-test", chat: async () => {
      throw new Error("unexpected external provider call");
    } },
    features: { keyEvidenceShadow: { enabled: true }, autoLinking: false },
    worker: { manualWorker: true },
  });
}

function assertOffsets(result: KeyEvidenceShadowResult, originals: ReadonlyMap<string, string>) {
  for (const fragment of result.evidence) {
    assert.equal(originals.get(fragment.sourceMemoryId)?.slice(fragment.start, fragment.end), fragment.text);
  }
  for (const transition of result.update?.transitions ?? []) {
    for (const value of [transition.before, transition.after]) {
      assert.ok(result.evidence.some((fragment) => fragment.sourceMemoryId === transition.sourceMemoryId
        && value.start >= fragment.start && value.end <= fragment.end && value.end > value.start));
    }
  }
}

test("spread a fixed scan budget across long archival sources and rank late anchored evidence", async () => {
  const nemos = localMemory();
  try {
    const user = nemos.forUser("reader");
    const filler = "Unrelated maintenance notes are filed independently. ".repeat(390);
    const middle = "The Saffron vessel weighs 41 kg.";
    const end = "\ud83d\udccc The Saffron vessel has a duration of 16 hours.";
    const raw = filler + middle + " " + filler + end;
    const { archival } = await user.ingest(raw, { skipAnalysis: true });
    const packet = await user.recall("What are the weight and duration of the Saffron vessel?", {
      entities: ["Saffron vessel"],
    });
    const shadow = user.recallKeyEvidenceShadow(packet, { strategy: "enhanced" });
    assert.equal(shadow.status, "covered", JSON.stringify(shadow));
    assert.deepEqual(shadow.coverage.matched, ["measurement", "metric:duration", "metric:weight"]);
    assert.ok(shadow.evidence.some((fragment) => fragment.text === middle));
    assert.ok(shadow.evidence.some((fragment) => fragment.text === end));
    assertOffsets(shadow, new Map([[archival.id, raw]]));
    assert.equal(shadow.diagnostics?.scan.chars, 24_000);
    assert.equal(shadow.diagnostics?.scan.windows, 5);
    assert.equal(shadow.diagnostics?.scan.clippedSources, 1);
    assert.ok(shadow.diagnostics.scan.skippedSpans > 0);
    assert.deepEqual(shadow, user.recallKeyEvidenceShadow(packet, { strategy: "enhanced" }));

    const tiny = user.recallKeyEvidenceShadow(packet, { strategy: "enhanced", maxChars: 3 });
    assert.equal(tiny.status, "no_evidence");
    assert.equal(tiny.diagnostics?.ranking.overBudget, shadow.diagnostics.candidates.eligible);
    assert.equal(tiny.budget.usedChars, 0);
    assert.doesNotMatch(JSON.stringify(shadow.diagnostics), /Saffron|vessel|maintenance|41 kg|16 hours/);
  } finally {
    await nemos.close();
  }
});

test("bind a localized metric without requiring a second topic word, not a similar name or competing clause", async () => {
  const nemos = localMemory();
  try {
    const user = nemos.forUser("reader");
    const { archival } = await user.ingest(
      "Le co\u00fbt d'\u00c9rable est de 72 euros. Le co\u00fbt d'\u00c9rables est de 48 euros. "
      + "\u00c9rable est proche d'Ambre, dont le co\u00fbt est de 90 euros. "
      + "Le co\u00fbt de \u00c9rable est peut-\u00eatre de 70 euros.", { skipAnalysis: true });
    const shadow = user.recallKeyEvidenceShadow(await user.recall("Quel est le co\u00fbt de \u00c9rable ?"), { strategy: "enhanced" });
    assert.equal(shadow.status, "covered");
    assert.deepEqual(shadow.evidence.map((item) => item.text), ["Le co\u00fbt d'\u00c9rable est de 72 euros."]);
    assertOffsets(shadow, new Map([[archival.id, archival.content]]));
    assert.ok(shadow.diagnostics!.candidates.rejected.uncertainty > 0);
  } finally {
    await nemos.close();
  }
});

test("keep a grounded lexical fallback without promoting an incidental value owner", async () => {
  const nemos = localMemory();
  try {
    const user = nemos.forUser("reader");
    const { archival } = await user.ingest(
      "The Mistral proposal cost 28 USD. The Mistral proposal cost beside another program is 31 USD. "
      + "The adjacent proposal cost 82 USD. Mistral is mentioned alongside the proposal costing 12 USD.",
      { skipAnalysis: true });
    const shadow = user.recallKeyEvidenceShadow(await user.recall("What was the cost of the chilled Mistral proposal?"), { strategy: "enhanced" });
    assert.deepEqual(shadow.evidence.map((item) => item.text), ["The Mistral proposal cost 28 USD."]);
    assert.equal(shadow.diagnostics?.candidates.relaxed, 1);
    assertOffsets(shadow, new Map([[archival.id, archival.content]]));
  } finally {
    await nemos.close();
  }
});

test("carry a metric from a heading and local label, but not an ambiguous antecedent or another paragraph", async () => {
  const nemos = localMemory();
  try {
    const user = nemos.forUser("reader");
    const { archival } = await user.ingest(
      "Nimbus kit. Cost: 82 USD.\n\nNimbus kit\n\nCost: 92 USD.\n\n"
      + "Nimbus kit and Verdel kit were displayed. It cost 30 USD.\n\n"
      + "The Nimbus kit has a spare component costing 69 USD.", { skipAnalysis: true });
    const packet = await user.recall("What was the cost of the Nimbus kit?", { entities: ["Nimbus kit"] });
    const result = user.recallKeyEvidenceShadow(packet, { strategy: "enhanced" });
    assert.equal(result.status, "covered");
    assert.deepEqual(result.evidence.map((fragment) => fragment.text), ["Nimbus kit. Cost: 82 USD."]);
    assert.equal(result.evidence[0]?.kind, "adjacent");
    assertOffsets(result, new Map([[archival.id, archival.content]]));
    assert.equal(user.recallKeyEvidenceShadow(packet, { strategy: "enhanced", includeAdjacent: false }).status, "no_evidence");
  } finally {
    await nemos.close();
  }
});

test("preserve explicit before and after ranges in Spanish and in reverse sentence order without timestamps", async () => {
  const nemos = localMemory();
  try {
    const user = nemos.forUser("reader");
    const first = await user.ingest("El puerto Boreal cambi\u00f3 de 4201 a 6201.", { skipAnalysis: true });
    const second = await user.ingest("The Vela endpoint is now Pine. The Vela endpoint was previously Ash.",
      { skipAnalysis: true });
    const spanish = await user.recall("\u00bfC\u00f3mo cambi\u00f3 el puerto Boreal?", { entities: ["puerto Boreal"] });
    const english = await user.recall("How did the Vela endpoint change?", { entities: ["Vela endpoint"] });
    const originals = new Map([first, second].map(({ archival }) => [archival.id, archival.content]));
    for (const [result, before, after, basis] of [
      [user.recallKeyEvidenceShadow(spanish, { strategy: "enhanced" }), "4201", "6201", "explicit_change"],
      [user.recallKeyEvidenceShadow(english, { strategy: "enhanced" }), "Ash", "Pine", "paired_statements"],
    ] as const) {
      assert.equal(result.status, "covered");
      assert.equal(result.update?.status, "explicit");
      assert.ok(result.coverage.matched.includes("update_transition"));
      const link = result.update.transitions[0]!;
      assert.equal(link.basis, basis);
      const raw = originals.get(link.sourceMemoryId)!;
      assert.equal(raw.slice(link.before.start, link.before.end), before);
      assert.equal(raw.slice(link.after.start, link.after.end), after);
      assertOffsets(result, originals);
    }
    const noPair = user.recallKeyEvidenceShadow(english, { strategy: "enhanced", includeAdjacent: false });
    assert.equal(noPair.status, "partial");
    assert.deepEqual(noPair.update?.transitions, []);
    assert.ok(noPair.coverage.missing.includes("update_transition"));
  } finally {
    await nemos.close();
  }
});

test("keep UTF-16 offsets for a Chinese update and leave an unrelated setting out", async () => {
  const nemos = localMemory();
  try {
    const user = nemos.forUser("reader");
    const raw = "\u6b64\u4e3a\u8bbe\u5907\u65e5\u5fd7\uff1b\u971c\u6cb3\u7aef\u53e3\u75314203\u6539\u4e3a6203\u3002"
      + "\u971c\u6cb3\u5e26\u5bbd\u753140\u6539\u4e3a70\u3002";
    const { archival } = await user.ingest(raw, { skipAnalysis: true });
    const packet = await user.recall("\u971c\u6cb3\u7aef\u53e3\u5982\u4f55\u53d8\u66f4\uff1f", {
      entities: ["\u971c\u6cb3\u7aef\u53e3"],
    });
    const result = user.recallKeyEvidenceShadow(packet, { strategy: "enhanced" });
    assert.equal(result.status, "covered");
    assert.equal(result.update?.status, "explicit");
    assert.equal(result.evidence.length, 1);
    const [link] = result.update.transitions;
    assert.equal(raw.slice(link!.before.start, link!.before.end), "4203");
    assert.equal(raw.slice(link!.after.start, link!.after.end), "6203");
    assertOffsets(result, new Map([[archival.id, raw]]));
  } finally {
    await nemos.close();
  }
});

test("do not convert independent or conflicting dated claims into an update", async () => {
  const nemos = localMemory();
  try {
    const user = nemos.forUser("reader");
    const old = await user.ingest("The Tamarind router port is 4403.", {
      skipAnalysis: true, contentDate: "2025-01-06",
    });
    const newer = await user.ingest("The Tamarind router port is 5503.", {
      skipAnalysis: true, contentDate: "2025-07-09",
    });
    const options = { entities: ["Tamarind router"], maxResults: 10 };
    const packet = await user.recall("What is the current Tamarind router port?", options);
    const result = user.recallKeyEvidenceShadow(packet, { strategy: "enhanced" });
    assert.equal(result.status, "partial");
    assert.deepEqual(result.update, { status: "ambiguous", transitions: [] });
    assert.ok(result.coverage.missing.includes("unambiguous_update"));
    const originals = new Map([old, newer].map(({ archival }) => [archival.id, archival.content]));
    assert.deepEqual(new Set(result.evidence.map((fragment) => fragment.sourceMemoryId)), new Set(originals.keys()));
    assertOffsets(result, originals);
    assert.equal(user.recallKeyEvidenceShadow(packet, { strategy: "enhanced", maxFragments: 1 }).update?.status, "ambiguous");

    const correction = await user.ingest("The Tamarind router port changed from 4403 to 5503.", { skipAnalysis: true });
    originals.set(correction.archival.id, correction.archival.content);
    const revised = user.recallKeyEvidenceShadow(await user.recall("Did the Tamarind router port change?", options), { strategy: "enhanced" });
    assert.equal(revised.update?.status, "explicit");
    assert.equal(revised.update.transitions[0]?.sourceMemoryId, correction.archival.id);
    assertOffsets(revised, originals);

    const rival = await user.ingest("The Tamarind router port changed from 4403 to 6603.", { skipAnalysis: true });
    originals.set(rival.archival.id, rival.archival.content);
    const conflicted = user.recallKeyEvidenceShadow(await user.recall("Did the Tamarind router port change?", options), { strategy: "enhanced" });
    assert.equal(conflicted.status, "partial");
    assert.equal(conflicted.update?.status, "ambiguous");
    assert.equal(conflicted.update.transitions.length, 2);
    assertOffsets(conflicted, originals);
  } finally {
    await nemos.close();
  }
});

test("recheck source revocation before exposing update links or scan diagnostics from an old packet", async () => {
  const nemos = localMemory();
  try {
    const user = nemos.forUser("reader");
    const { archival } = await user.ingest("The Tempest dock number changed from 14 to 17.", { skipAnalysis: true });
    const packet = await user.recall("Did the Tempest dock number change?", { entities: ["Tempest dock"] });
    assert.equal(user.recallKeyEvidenceShadow(packet, { strategy: "enhanced" }).update?.status, "explicit");
    nemos.raw().storage.retractRealWorldObservationsBySource("default", "reader", archival.id,
      "2026-01-03T00:00:00.000Z", "test");
    const revoked = user.recallKeyEvidenceShadow(packet, { strategy: "enhanced" });
    assert.equal(revoked.status, "no_evidence");
    assert.equal(revoked.diagnostics?.scan.sources, 0);
    assert.equal(revoked.diagnostics?.update.explicit, 0);
    assert.deepEqual(revoked.update, { status: "unresolved", transitions: [] });
    assert.deepEqual(revoked.evidence, []);
  } finally {
    await nemos.close();
  }
});

test("a linked same-paragraph uncertainty qualifier prevents an apparent change from becoming explicit", async () => {
  const nemos = localMemory();
  try {
    const user = nemos.forUser("reader");
    await user.ingest("The Quartz intake limit changed from 10 to 15; this change is not confirmed.", {
      skipAnalysis: true,
    });
    const packet = await user.recall("Did the Quartz intake limit change?", { entities: ["Quartz intake limit"] });
    const result = user.recallKeyEvidenceShadow(packet, { strategy: "enhanced" });
    assert.equal(result.status, "no_evidence");
    assert.deepEqual(result.update, { status: "unresolved", transitions: [] });
    assert.ok(result.diagnostics!.candidates.rejected.uncertainty >= 1);
  } finally {
    await nemos.close();
  }
});
