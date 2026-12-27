import assert from "node:assert/strict";
import { test } from "node:test";
import { Nemos } from "../../src/index.js";

function createNemos(): Nemos {
  return new Nemos({
    storage: { type: "memory" },
    llm: { provider: "custom", chat: async () => '{"memories":[]}' },
    embedding: { provider: "none" },
    features: { autoLinking: false },
    worker: { manualWorker: true },
  });
}

test("alpha.27 different narratives do not accumulate an unproven lower bound", async () => {
  const nemos = createNemos();
  const user = nemos.forUser("alice");
  try {
    await user.write({
      layer: "episodic",
      type: "user",
      content: "I attended the Lima workshop at River Hall on Monday.",
      eventAt: "2026-09-07T09:00:00Z",
      source: { authoritative: false, origin: "conservative-count-test", chain_depth: 1 },
    });
    await user.write({
      layer: "episodic",
      type: "user",
      content: "I attended the Lima workshop at River Hall on Tuesday.",
      eventAt: "2026-09-08T09:00:00Z",
      source: { authoritative: false, origin: "conservative-count-test", chain_depth: 1 },
    });
    const packet = await user.recall("How many Lima workshops did I attend at River Hall?", {
      includeRelated: false,
      maxResults: 10,
    });
    assert.equal(packet.event_count?.certainty, "ambiguous");
    assert.equal(packet.event_count?.value, undefined);
    assert.equal(packet.event_count?.lower_bound, 1);
    assert.equal(packet.event_count?.upper_bound, 2);
    assert.ok(packet.event_count?.ambiguity_reasons.includes("uncertain_identity"));
  } finally {
    await nemos.close();
  }
});

test("alpha.27 an unparsed cutoff anchor refuses exact and a speculative positive lower bound", async () => {
  const nemos = createNemos();
  const user = nemos.forUser("alice");
  try {
    for (const [content, eventAt] of [
      ["I attended the November Quebec workshop in 2025.", "2025-11-10T09:00:00Z"],
      ["I attended the November Quebec workshop in 2026.", "2026-11-10T09:00:00Z"],
    ] as const) {
      await user.write({
        layer: "episodic",
        type: "user",
        content,
        eventAt,
        source: { authoritative: false, origin: "conservative-count-test", chain_depth: 1 },
      });
    }
    const packet = await user.recall("How many November Quebec workshops did I attend before 2026?", {
      includeRelated: false,
      maxResults: 10,
      now: "2027-01-01T00:00:00Z",
    });
    assert.equal(packet.event_count?.certainty, "ambiguous");
    assert.equal(packet.event_count?.value, undefined);
    assert.equal(packet.event_count?.lower_bound, 0);
    assert.ok(packet.event_count?.ambiguity_reasons.includes("unresolved_time_scope"));
  } finally {
    await nemos.close();
  }
});

test("alpha.27 a parsed range counts only completed in-range evidence", async () => {
  const nemos = createNemos();
  const user = nemos.forUser("alice");
  const write = (content: string, eventAt: string) => user.write({
    layer: "episodic" as const,
    type: "user" as const,
    content,
    eventAt,
    source: { authoritative: false, origin: "conservative-count-test", chain_depth: 1 },
  });
  try {
    const completed = await write("I attended the Oscar workshop in 2026.", "2026-04-10T09:00:00Z");
    const planned = await write("I plan to attend the Oscar workshop in 2026.", "2026-05-10T09:00:00Z");
    const uncertain = await write("I may have attended the Oscar workshop in 2026, but I am not sure.", "2026-06-10T09:00:00Z");
    await write("I attended the Oscar workshop in 2025.", "2025-04-10T09:00:00Z");

    const packet = await user.recall("How many Oscar workshops did I attend in 2026?", {
      includeRelated: false,
      maxResults: 10,
      now: "2027-01-01T00:00:00Z",
    });
    assert.equal(packet.event_count?.certainty, "exact");
    assert.equal(packet.event_count?.value, 1);
    assert.deepEqual(packet.event_count?.relevant_memory_ids, [completed.id]);
    assert.ok(packet.event_count?.excluded_memory_ids.includes(planned.id));
    assert.ok(packet.event_count?.excluded_memory_ids.includes(uncertain.id));
  } finally {
    await nemos.close();
  }
});

test("alpha.27 an in-range narrative without event time cannot support exact or a positive lower bound", async () => {
  const nemos = createNemos();
  const user = nemos.forUser("alice");
  try {
    await user.write({
      layer: "episodic",
      type: "user",
      content: "I attended the Papa workshop.",
      source: { authoritative: false, origin: "conservative-count-test", chain_depth: 1 },
    });
    const packet = await user.recall("How many Papa workshops did I attend in 2026?", {
      includeRelated: false,
      maxResults: 10,
      now: "2027-01-01T00:00:00Z",
      timeRange: { from: "2026-01-01", to: "2026-12-31" },
    });
    assert.equal(packet.event_count?.certainty, "ambiguous");
    assert.equal(packet.event_count?.value, undefined);
    assert.equal(packet.event_count?.lower_bound, 0);
    assert.ok(packet.event_count?.ambiguity_reasons.includes("unresolved_time_scope"));
  } finally {
    await nemos.close();
  }
});
