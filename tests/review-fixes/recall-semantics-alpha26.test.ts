import assert from "node:assert/strict";
import { test } from "node:test";
import { Nemos, type MemoryPacket } from "../../src/index.js";

function createNemos(): Nemos {
  return new Nemos({
    storage: { type: "memory" },
    llm: { provider: "custom", chat: async () => '{"memories":[]}' },
    embedding: { provider: "none" },
    features: { autoLinking: false },
    worker: { manualWorker: true },
  });
}

async function writeEvent(
  nemos: Nemos,
  content: string,
  eventAt?: string,
  archivalRef?: string,
) {
  return nemos.forUser("alice").write({
    layer: "episodic",
    type: "user",
    content,
    ...(eventAt ? { eventAt } : {}),
    ...(archivalRef ? { archival_ref: archivalRef, source_event_ids: [archivalRef] } : {}),
    source: { authoritative: false, origin: "test", chain_depth: 1 },
  });
}

function assertState(packet: MemoryPacket, memoryId: string, expected: string, query = ""): void {
  const item = packet.items.find((candidate) => candidate.memory.id === memoryId);
  assert.ok(item, `missing recall item ${memoryId} for ${query}; got ${packet.items.map((value) => value.memory.content).join(" | ")}`);
  assert.equal(item.interpretation?.evidence_state, expected);
}

test("alpha.26 completed evidence wins a same-action single-event choice over a plan", async () => {
  const nemos = createNemos();
  const user = nemos.forUser("alice");
  try {
    const plannedSource = await user.ingest(
      "I plan to visit the Atlas Museum next Saturday.",
      { skipAnalysis: true, contentDate: "2026-01-03T10:00:00Z" },
    );
    const completedSource = await user.ingest(
      "I visited the Atlas Museum and toured the ceramics hall.",
      { skipAnalysis: true, contentDate: "2026-01-10T10:00:00Z" },
    );
    const planned = await writeEvent(
      nemos,
      "The user plans to visit the Atlas Museum.",
      "2026-01-03T10:00:00Z",
      plannedSource.archival.id,
    );
    const completed = await writeEvent(
      nemos,
      "The user visited the Atlas Museum and toured the ceramics hall.",
      "2026-01-10T10:00:00Z",
      completedSource.archival.id,
    );

    const packet = await user.recall("Which Atlas Museum did I visit?", {
      now: "2026-02-01T00:00:00Z",
      includeRelated: false,
      maxResults: 6,
    });
    const ids = packet.items.map((item) => item.memory.id);
    assert.equal(packet.query_plan.requested_fact_state, "completed");
    assert.ok(ids.includes(completed.id));
    assert.ok(!ids.includes(planned.id));
    assert.ok(!ids.includes(plannedSource.archival.id));
    assert.equal(completed.archival_ref, completedSource.archival.id);
    assertState(packet, completed.id, "completed");
  } finally {
    await nemos.close();
  }
});

test("alpha.26 bilingual state interpretation keeps requested state separate from evidence state", async () => {
  const nemos = createNemos();
  const user = nemos.forUser("alice");
  try {
    const recommendation = await writeEvent(nemos, "助手建议参加 Cedar 工作坊。", "2026-01-01T09:00:00Z");
    const intention = await writeEvent(nemos, "我想要参加 Birch 工作坊。", "2026-01-02T09:00:00Z");
    const plan = await writeEvent(nemos, "我计划参加 Maple 工作坊。", "2026-01-03T09:00:00Z");
    const completed = await writeEvent(nemos, "我已经参加了 Pine 工作坊。", "2026-01-04T09:00:00Z");
    const cancelled = await writeEvent(nemos, "我取消了 Elm 工作坊的安排。", "2026-01-05T09:00:00Z");
    const negated = await writeEvent(nemos, "我没有参加 Ash 工作坊。", "2026-01-06T09:00:00Z");
    const unknown = await writeEvent(nemos, "Quartz workshop status is unclear.", "2026-01-07T09:00:00Z");

    const cases = [
      ["Cedar 工作坊有什么建议？", recommendation.id, "recommendation"],
      ["我对 Birch 工作坊有什么意向？", intention.id, "intention"],
      ["我计划参加哪个 Maple 工作坊？", plan.id, "plan"],
      ["我已经参加了哪个 Pine 工作坊？", completed.id, "completed"],
      ["我取消了哪个 Elm 工作坊？", cancelled.id, "cancelled"],
      ["我没有参加哪个 Ash 工作坊？", negated.id, "negated"],
      ["Quartz workshop unclear", unknown.id, "unknown"],
    ] as const;
    for (const [query, id, state] of cases) {
      const packet = await user.recall(query, {
        now: "2026-02-01T00:00:00Z",
        includeRelated: false,
        maxResults: 4,
      });
      assert.equal(packet.query_plan.requested_fact_state, state);
      assertState(packet, id, state, query);
    }

    const mismatch = await user.recall("我已经参加 Ash 工作坊了吗？", {
      now: "2026-02-01T00:00:00Z",
      includeRelated: false,
    });
    assert.equal(mismatch.query_plan.requested_fact_state, "completed");
    assertState(mismatch, negated.id, "negated");
  } finally {
    await nemos.close();
  }
});

test("alpha.26 temporal answers use event time instead of message time for order, earliest, latest, and span", async () => {
  const nemos = createNemos();
  const user = nemos.forUser("alice");
  try {
    const launch = await writeEvent(nemos, "Orion launch milestone completed.", "2026-01-10T00:00:00Z");
    const kickoff = await writeEvent(nemos, "Orion kickoff milestone completed.", "2026-01-01T00:00:00Z");

    const ordered = await user.recall("Put all Orion milestones in chronological order.", {
      now: "2026-02-01T00:00:00Z",
      includeRelated: false,
      maxResults: 4,
    });
    assert.equal(ordered.temporal_answer?.relation, "ordered");
    assert.equal(ordered.temporal_answer?.certainty, "exact");
    assert.deepEqual(ordered.temporal_answer?.ordered_memory_ids.slice(0, 2), [kickoff.id, launch.id]);
    assert.equal(ordered.items[0]?.interpretation?.temporal?.event_at, "2026-01-01T00:00:00.000Z");

    const earliest = await user.recall("What was the earliest Orion milestone?", {
      now: "2026-02-01T00:00:00Z",
      includeRelated: false,
    });
    assert.equal(earliest.temporal_answer?.selected_memory_id, kickoff.id);

    const latest = await user.recall("What was the most recently completed Orion milestone?", {
      now: "2026-02-01T00:00:00Z",
      includeRelated: false,
    });
    assert.equal(latest.temporal_answer?.selected_memory_id, launch.id);

    const span = await user.recall("How many days passed between Orion kickoff and launch?", {
      now: "2026-02-01T00:00:00Z",
      includeRelated: false,
    });
    assert.equal(span.temporal_answer?.certainty, "exact");
    assert.equal(span.temporal_answer?.span_days, 9);
    assert.equal(span.temporal_answer?.start?.event_at, "2026-01-01T00:00:00.000Z");
    assert.equal(span.temporal_answer?.end?.event_at, "2026-01-10T00:00:00.000Z");
  } finally {
    await nemos.close();
  }
});

test("alpha.26 ambiguous or conflicting event dates never produce a forced span", async () => {
  const nemos = createNemos();
  const user = nemos.forUser("alice");
  try {
    await writeEvent(nemos, "Nova design milestone completed without a reliable event date.");
    await writeEvent(nemos, "Nova release milestone completed.", "2026-01-10T00:00:00Z");
    const ambiguous = await user.recall("How many days passed between the Nova design and release milestones?", {
      now: "2026-02-01T00:00:00Z",
      includeRelated: false,
    });
    assert.equal(ambiguous.temporal_answer?.certainty, "ambiguous");
    assert.equal(ambiguous.temporal_answer?.span_days, undefined);

    const source = await user.ingest("Vega review occurred.", {
      skipAnalysis: true,
      contentDate: "2026-01-01T00:00:00Z",
    });
    await writeEvent(nemos, "Vega review milestone completed.", "2026-01-02T00:00:00Z", source.archival.id);
    await writeEvent(nemos, "Vega release milestone completed.", "2026-01-10T00:00:00Z");
    const conflicting = await user.recall("How many days passed between the Vega review and release milestones?", {
      now: "2026-02-01T00:00:00Z",
      includeRelated: false,
    });
    assert.equal(conflicting.temporal_answer?.certainty, "ambiguous");
    assert.equal(conflicting.temporal_answer?.span_days, undefined);
  } finally {
    await nemos.close();
  }
});

test("alpha.26 span binds named endpoints and ignores a third recalled event", async () => {
  const nemos = createNemos();
  const user = nemos.forUser("alice");
  try {
    const originalKickoff = "Lyra kickoff milestone completed with the charter intact.";
    const kickoff = await writeEvent(nemos, originalKickoff, "2026-01-01T00:00:00Z");
    await writeEvent(nemos, "Lyra security review milestone completed.", "2025-12-15T00:00:00Z");
    const launch = await writeEvent(nemos, "Lyra launch milestone completed.", "2026-01-10T00:00:00Z");

    const packet = await user.recall("How many days passed between Lyra kickoff and launch?", {
      now: "2026-02-01T00:00:00Z",
      includeRelated: false,
      maxResults: 6,
      maxTokens: 256,
    });
    assert.equal(packet.temporal_answer?.certainty, "exact");
    assert.equal(packet.temporal_answer?.span_days, 9);
    assert.equal(packet.temporal_answer?.start?.event_at, "2026-01-01T00:00:00.000Z");
    assert.equal(packet.temporal_answer?.end?.event_at, "2026-01-10T00:00:00.000Z");
    assert.equal(packet.items.find((item) => item.memory.id === kickoff.id)?.memory.content, originalKickoff);
    assert.equal(packet.items.find((item) => item.memory.id === launch.id)?.memory.content, "Lyra launch milestone completed.");
    assert.ok(packet.estimated_tokens <= 256);
  } finally {
    await nemos.close();
  }
});

test("alpha.26 a budget-truncated endpoint makes a span ambiguous", async () => {
  const nemos = createNemos();
  const user = nemos.forUser("alice");
  try {
    await writeEvent(nemos, "Helios kickoff milestone completed.", "2026-01-01T00:00:00Z");
    await writeEvent(nemos, "Helios launch milestone completed.", "2026-01-10T00:00:00Z");
    const packet = await user.recall("How many days passed between Helios kickoff and launch?", {
      now: "2026-02-01T00:00:00Z",
      includeRelated: false,
      maxResults: 1,
      maxTokens: 128,
    });
    assert.equal(packet.items.length, 1);
    assert.equal(packet.temporal_answer?.certainty, "ambiguous");
    assert.equal(packet.temporal_answer?.start, undefined);
    assert.equal(packet.temporal_answer?.end, undefined);
    assert.equal(packet.temporal_answer?.span_days, undefined);
    assert.ok(packet.estimated_tokens <= 128);
  } finally {
    await nemos.close();
  }
});

test("alpha.26 tied dates and month-only precision do not produce exact temporal conclusions", async () => {
  const nemos = createNemos();
  const user = nemos.forUser("alice");
  try {
    await writeEvent(nemos, "Aster alpha milestone completed.", "2026-01-01T00:00:00Z");
    await writeEvent(nemos, "Aster beta milestone completed.", "2026-01-01T00:00:00Z");
    await writeEvent(nemos, "Aster release milestone completed.", "2026-01-10T00:00:00Z");
    const earliest = await user.recall("What was the earliest Aster milestone?", {
      now: "2026-02-01T00:00:00Z",
      includeRelated: false,
    });
    assert.equal(earliest.temporal_answer?.certainty, "ambiguous");
    assert.equal(earliest.temporal_answer?.selected_memory_id, undefined);

    const tiedSpan = await user.recall("How many days passed between Aster alpha and beta?", {
      now: "2026-02-01T00:00:00Z",
      includeRelated: false,
    });
    assert.equal(tiedSpan.temporal_answer?.certainty, "ambiguous");
    assert.equal(tiedSpan.temporal_answer?.span_days, undefined);

    await writeEvent(nemos, "Mira design milestone completed.", "2026-01");
    await writeEvent(nemos, "Mira launch milestone completed.", "2026-02-10T00:00:00Z");
    const monthOnly = await user.recall("How many days passed between Mira design and launch?", {
      now: "2026-03-01T00:00:00Z",
      includeRelated: false,
    });
    assert.equal(monthOnly.temporal_answer?.certainty, "ambiguous");
    assert.equal(monthOnly.temporal_answer?.span_days, undefined);
  } finally {
    await nemos.close();
  }
});

test("alpha.26 reader text stays original while structured state and time remain available", async () => {
  const nemos = createNemos();
  const user = nemos.forUser("alice");
  try {
    const original = "I completed the Solace review.";
    const written = await writeEvent(nemos, original, "2026-01-08T12:00:00Z");
    const packet = await user.recall("When did I complete the Solace review?", {
      now: "2026-02-01T00:00:00Z",
      includeRelated: false,
      maxTokens: 128,
    });
    const item = packet.items.find((candidate) => candidate.memory.id === written.id);
    assert.equal(item?.memory.content, original);
    assert.equal(item?.memory.event_at, "2026-01-08T12:00:00Z");
    assert.equal(item?.interpretation?.evidence_state, "completed");
    assert.equal(item?.interpretation?.temporal?.event_at, "2026-01-08T12:00:00.000Z");
    assert.ok(packet.estimated_tokens <= 128);

    const context = await user.getRelevantContext("When did I complete the Solace review?", {
      now: "2026-02-01T00:00:00Z",
      includeRelated: false,
      asMarkdown: false,
      maxTokens: 128,
    });
    assert.equal(context, original);
  } finally {
    await nemos.close();
  }
});
