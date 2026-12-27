import assert from "node:assert/strict";
import { test } from "node:test";
import { Nemos, planRecallQuery } from "../../src/index.js";

test("alpha.27 event-count intent distinguishes occurrences from metrics, totals, frequency, and object quantities", () => {
  const eventCounts = [
    "How many times did I attend the workshop?",
    "How many volunteer events did I attend?",
    "What is the number of museum visits I made?",
    "我参加过几次志愿活动？",
    "我参加了多少场会议？",
  ];
  const otherQuantities = [
    "How many bicycles did I repair?",
    "How many clothes do I need to pick up?",
    "How much total money did I spend?",
    "How many days did the trip last?",
    "How often did I attend training?",
    "What is my weekly attendance frequency?",
    "我修了多少辆自行车？",
    "我总共跑了多少公里？",
    "这次旅行持续了多少天？",
    "我每周参加几次训练？",
    "我的参加频率是多少？",
  ];
  for (const query of eventCounts) {
    assert.equal(planRecallQuery(query).event_count_requested, true, query);
  }
  for (const query of otherQuantities) {
    assert.equal(planRecallQuery(query).event_count_requested, undefined, query);
  }
});

test("alpha.27 statistics use an isolated candidate view without deleting reader evidence", async () => {
  const nemos = new Nemos({
    storage: { type: "memory" },
    llm: { provider: "custom", chat: async () => '{"memories":[]}' },
    embedding: { provider: "none" },
    features: { autoLinking: false },
    worker: { manualWorker: true },
  });
  const user = nemos.forUser("alice");
  try {
    const write = (content: string, eventAt: string) => user.write({
      layer: "episodic" as const,
      type: "user" as const,
      content,
      eventAt,
      source: { authoritative: false, origin: "alpha27-intent-test", chain_depth: 1 },
    });
    const plan = await write("I plan to attend the Kilo workshop.", "2026-08-01T09:00:00Z");
    const completed = await write("I attended the Kilo workshop.", "2026-08-02T09:00:00Z");
    const otherSubject = await write("My daughter attended the Kilo workshop.", "2026-08-03T09:00:00Z");

    const packet = await user.recall("How many Kilo workshops did I attend?", {
      includeRelated: false,
      maxResults: 10,
      maxTokens: 1024,
    });
    const readerIds = new Set(packet.items.map((item) => item.memory.id));
    assert.ok(readerIds.has(plan.id), "plan evidence must remain in the recall packet");
    assert.ok(readerIds.has(completed.id), "counted evidence must remain in the recall packet");
    assert.ok(readerIds.has(otherSubject.id), "other-subject evidence must remain visible to the reader");
    assert.equal(packet.event_count?.value, 1);
    assert.deepEqual(packet.event_count?.relevant_memory_ids, [completed.id]);
    assert.ok(packet.event_count?.excluded_memory_ids.includes(plan.id));
    assert.ok(packet.event_count?.excluded_memory_ids.includes(otherSubject.id));
  } finally {
    await nemos.close();
  }
});
